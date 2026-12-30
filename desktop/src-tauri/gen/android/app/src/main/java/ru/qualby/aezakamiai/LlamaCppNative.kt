package ru.qualby.aezakamiai

import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean

object LlamaCppNative {
  private const val TAG = "AezakamiLlamaNative"
  private val loaded = AtomicBoolean(false)
  private val attempted = AtomicBoolean(false)

  interface TokenCallback {
    fun onToken(piece: String): Boolean
  }

  /** Non-blocking check that never triggers System.loadLibrary or llama_backend_init on startup. */
  fun isLoaded(): Boolean = loaded.get()

  fun isAvailable(): Boolean {
    if (loaded.get()) return true
    if (attempted.compareAndSet(false, true)) {
      try {
        System.loadLibrary("aezakami_llama")
        nativeInitBackend()
        loaded.set(true)
        Log.i(TAG, "libaezakami_llama.so loaded successfully")
      } catch (e: UnsatisfiedLinkError) {
        Log.w(TAG, "libaezakami_llama.so unavailable in this build: ${e.message}")
      } catch (e: Throwable) {
        Log.e(TAG, "Failed to initialize llama.cpp native bridge", e)
      }
    }
    return loaded.get()
  }

  @JvmStatic external fun nativeInitBackend()
  @JvmStatic external fun nativeLoadModel(path: String, nCtx: Int, nThreads: Int, nBatch: Int): Long
  @JvmStatic external fun nativeFreeModel(handle: Long)
  @JvmStatic external fun nativeCancel(handle: Long)
  @JvmStatic external fun nativeApplyChatTemplate(
    handle: Long,
    roles: Array<String>,
    contents: Array<String>,
    addAssistant: Boolean,
  ): String
  @JvmStatic external fun nativeCountPromptTokens(handle: Long, prompt: String): Int
  @JvmStatic external fun nativeGenerate(
    handle: Long,
    prompt: String,
    maxTokens: Int,
    temperature: Float,
    topP: Float,
    topK: Int,
    callback: TokenCallback,
  ): Int
}
