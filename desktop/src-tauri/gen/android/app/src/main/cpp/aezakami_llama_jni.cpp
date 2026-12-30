#include <jni.h>
#include <android/log.h>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#include "llama.h"

#define LOG_TAG "AezakamiLlamaJNI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

struct LlamaSessionHandle {
    llama_model * model = nullptr;
    llama_context * ctx = nullptr;
    const llama_vocab * vocab = nullptr;
    int32_t n_ctx = 4096;
    int32_t n_batch = 512;
    std::atomic<bool> cancelled{false};
    std::mutex mutex;
};

bool abort_callback_fn(void * data) {
    auto * handle = reinterpret_cast<LlamaSessionHandle *>(data);
    return handle != nullptr && handle->cancelled.load(std::memory_order_relaxed);
}

// Convert UTF-8 byte sequence to UTF-16 so JNI NewString handles all Unicode
// (Cyrillic, 4-byte emoji surrogate pairs, etc.) without CheckJNI Modified-UTF-8 crashes.
std::u16string utf8_to_utf16(const std::string & utf8) {
    std::u16string out;
    out.reserve(utf8.size());
    size_t i = 0;
    const size_t n = utf8.size();
    while (i < n) {
        uint32_t cp = 0;
        unsigned char c = static_cast<unsigned char>(utf8[i]);
        if (c < 0x80) {
            cp = c;
            i += 1;
        } else if ((c & 0xE0) == 0xC0 && i + 1 < n) {
            cp = ((c & 0x1F) << 6) | (static_cast<unsigned char>(utf8[i + 1]) & 0x3F);
            i += 2;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < n) {
            cp = ((c & 0x0F) << 12) |
                 ((static_cast<unsigned char>(utf8[i + 1]) & 0x3F) << 6) |
                 (static_cast<unsigned char>(utf8[i + 2]) & 0x3F);
            i += 3;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < n) {
            cp = ((c & 0x07) << 18) |
                 ((static_cast<unsigned char>(utf8[i + 1]) & 0x3F) << 12) |
                 ((static_cast<unsigned char>(utf8[i + 2]) & 0x3F) << 6) |
                 (static_cast<unsigned char>(utf8[i + 3]) & 0x3F);
            i += 4;
        } else {
            cp = 0xFFFD;
            i += 1;
        }
        if (cp <= 0xFFFF) {
            out.push_back(static_cast<char16_t>(cp));
        } else {
            cp -= 0x10000;
            out.push_back(static_cast<char16_t>(0xD800 + (cp >> 10)));
            out.push_back(static_cast<char16_t>(0xDC00 + (cp & 0x3FF)));
        }
    }
    return out;
}

jstring to_jstring(JNIEnv * env, const std::string & utf8) {
    std::u16string u16 = utf8_to_utf16(utf8);
    return env->NewString(reinterpret_cast<const jchar *>(u16.data()), static_cast<jsize>(u16.size()));
}

std::string from_jstring(JNIEnv * env, jstring jstr) {
    if (!jstr) return {};
    const jchar * chars = env->GetStringChars(jstr, nullptr);
    jsize len = env->GetStringLength(jstr);
    if (!chars) return {};
    std::string out;
    out.reserve(static_cast<size_t>(len) * 2);
    for (jsize i = 0; i < len; ++i) {
        uint32_t cp = chars[i];
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < len) {
            uint32_t low = chars[i + 1];
            if (low >= 0xDC00 && low <= 0xDFFF) {
                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                ++i;
            }
        }
        if (cp < 0x80) {
            out.push_back(static_cast<char>(cp));
        } else if (cp < 0x800) {
            out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp < 0x10000) {
            out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }
    env->ReleaseStringChars(jstr, chars);
    return out;
}

// Extract complete UTF-8 prefix from pending buffer, leaving any trailing incomplete sequence.
std::string drain_valid_utf8(std::string & pending) {
    size_t n = pending.size();
    size_t valid_end = 0;
    size_t i = 0;
    while (i < n) {
        unsigned char c = static_cast<unsigned char>(pending[i]);
        size_t need = 1;
        if (c < 0x80) {
            need = 1;
        } else if ((c & 0xE0) == 0xC0) {
            need = 2;
        } else if ((c & 0xF0) == 0xE0) {
            need = 3;
        } else if ((c & 0xF8) == 0xF0) {
            need = 4;
        } else {
            // Invalid leading byte, skip to avoid deadlock
            i += 1;
            valid_end = i;
            continue;
        }
        if (i + need > n) {
            break; // Incomplete multi-byte character at tail; keep for next token
        }
        i += need;
        valid_end = i;
    }
    if (valid_end == 0) return {};
    std::string ready = pending.substr(0, valid_end);
    pending.erase(0, valid_end);
    return ready;
}

std::string build_chatml_fallback(const std::vector<std::string> & roles,
                                  const std::vector<std::string> & contents,
                                  bool add_assistant) {
    std::string out;
    for (size_t i = 0; i < roles.size(); ++i) {
        out += "<|im_start|>";
        out += roles[i];
        out += "\n";
        out += contents[i];
        out += "<|im_end|>\n";
    }
    if (add_assistant) {
        out += "<|im_start|>assistant\n";
    }
    return out;
}

} // namespace

extern "C" {

JNIEXPORT void JNICALL
Java_ru_qualby_aezakamiai_LlamaCppNative_nativeInitBackend(JNIEnv *, jclass) {
    static std::once_flag init_flag;
    std::call_once(init_flag, []() {
        llama_backend_init();
        LOGI("llama.cpp backend initialized");
    });
}

JNIEXPORT jlong JNICALL
Java_ru_qualby_aezakamiai_LlamaCppNative_nativeLoadModel(
    JNIEnv * env,
    jclass,
    jstring jpath,
    jint n_ctx,
    jint n_threads,
    jint n_batch
) {
    std::string path = from_jstring(env, jpath);
    if (path.empty()) return 0;

    llama_model_params mparams = llama_model_default_params();
    mparams.n_gpu_layers = 0;

    llama_model * model = llama_model_load_from_file(path.c_str(), mparams);
    if (!model) {
        LOGE("Failed to load GGUF model: %s", path.c_str());
        return 0;
    }

    auto * handle = new LlamaSessionHandle();
    handle->model = model;
    handle->vocab = llama_model_get_vocab(model);
    handle->n_ctx = n_ctx > 512 ? n_ctx : 2048;
    handle->n_batch = n_batch > 64 ? n_batch : 512;

    llama_context_params cparams = llama_context_default_params();
    cparams.n_ctx = static_cast<uint32_t>(handle->n_ctx);
    cparams.n_batch = static_cast<uint32_t>(handle->n_batch);
    cparams.n_ubatch = static_cast<uint32_t>(handle->n_batch);
    cparams.n_threads = n_threads > 0 ? n_threads : 4;
    cparams.n_threads_batch = n_threads > 0 ? n_threads : 4;
    cparams.abort_callback = abort_callback_fn;
    cparams.abort_callback_data = handle;

    llama_context * ctx = llama_init_from_model(model, cparams);
    if (!ctx) {
        LOGE("Failed to create llama_context for %s (n_ctx=%d)", path.c_str(), handle->n_ctx);
        llama_model_free(model);
        delete handle;
        return 0;
    }

    handle->ctx = ctx;
    LOGI("Loaded GGUF model %s (n_ctx=%d, threads=%d)", path.c_str(), handle->n_ctx, cparams.n_threads);
    return reinterpret_cast<jlong>(handle);
}

JNIEXPORT void JNICALL
Java_ru_qualby_aezakamiai_LlamaCppNative_nativeFreeModel(JNIEnv *, jclass, jlong ptr) {
    if (ptr == 0) return;
    auto * handle = reinterpret_cast<LlamaSessionHandle *>(ptr);
    handle->cancelled.store(true, std::memory_order_relaxed);
    {
        std::lock_guard<std::mutex> lock(handle->mutex);
        if (handle->ctx) {
            llama_free(handle->ctx);
            handle->ctx = nullptr;
        }
        if (handle->model) {
            llama_model_free(handle->model);
            handle->model = nullptr;
        }
    }
    delete handle;
    LOGI("Freed GGUF model handle");
}

JNIEXPORT void JNICALL
Java_ru_qualby_aezakamiai_LlamaCppNative_nativeCancel(JNIEnv *, jclass, jlong ptr) {
    if (ptr == 0) return;
    auto * handle = reinterpret_cast<LlamaSessionHandle *>(ptr);
    handle->cancelled.store(true, std::memory_order_relaxed);
}

JNIEXPORT jstring JNICALL
Java_ru_qualby_aezakamiai_LlamaCppNative_nativeApplyChatTemplate(
    JNIEnv * env,
    jclass,
    jlong ptr,
    jobjectArray jroles,
    jobjectArray jcontents,
    jboolean add_assistant
) {
    if (ptr == 0 || !jroles || !jcontents) return to_jstring(env, "");
    auto * handle = reinterpret_cast<LlamaSessionHandle *>(ptr);

    jsize count = env->GetArrayLength(jroles);
    jsize ccount = env->GetArrayLength(jcontents);
    if (ccount < count) count = ccount;

    std::vector<std::string> roles;
    std::vector<std::string> contents;
    roles.reserve(static_cast<size_t>(count));
    contents.reserve(static_cast<size_t>(count));

    size_t approx_chars = 128;
    for (jsize i = 0; i < count; ++i) {
        auto jr = reinterpret_cast<jstring>(env->GetObjectArrayElement(jroles, i));
        auto jc = reinterpret_cast<jstring>(env->GetObjectArrayElement(jcontents, i));
        roles.push_back(from_jstring(env, jr));
        contents.push_back(from_jstring(env, jc));
        approx_chars += roles.back().size() + contents.back().size() + 32;
        if (jr) env->DeleteLocalRef(jr);
        if (jc) env->DeleteLocalRef(jc);
    }

    std::vector<llama_chat_message> msgs;
    msgs.reserve(roles.size());
    for (size_t i = 0; i < roles.size(); ++i) {
        msgs.push_back(llama_chat_message{roles[i].c_str(), contents[i].c_str()});
    }

    const char * tmpl = llama_model_chat_template(handle->model, nullptr);
    if (tmpl && tmpl[0] != '\0') {
        std::vector<char> buf(approx_chars * 2 + 256);
        int32_t res = llama_chat_apply_template(
            tmpl,
            msgs.data(),
            msgs.size(),
            add_assistant == JNI_TRUE,
            buf.data(),
            static_cast<int32_t>(buf.size())
        );
        if (res > static_cast<int32_t>(buf.size())) {
            buf.resize(static_cast<size_t>(res) + 64);
            res = llama_chat_apply_template(
                tmpl,
                msgs.data(),
                msgs.size(),
                add_assistant == JNI_TRUE,
                buf.data(),
                static_cast<int32_t>(buf.size())
            );
        }
        if (res > 0) {
            return to_jstring(env, std::string(buf.data(), static_cast<size_t>(res)));
        }
    }

    std::string fallback = build_chatml_fallback(roles, contents, add_assistant == JNI_TRUE);
    return to_jstring(env, fallback);
}

JNIEXPORT jint JNICALL
Java_ru_qualby_aezakamiai_LlamaCppNative_nativeCountPromptTokens(
    JNIEnv * env, jclass, jlong ptr, jstring jprompt
) {
    if (ptr == 0 || !jprompt) return -1;
    auto * handle = reinterpret_cast<LlamaSessionHandle *>(ptr);
    std::lock_guard<std::mutex> lock(handle->mutex);
    const std::string prompt = from_jstring(env, jprompt);
    const int32_t count = llama_tokenize(
        handle->vocab, prompt.data(), static_cast<int32_t>(prompt.size()),
        nullptr, 0, true, true
    );
    return count == INT32_MIN ? -1 : -count;
}

JNIEXPORT jint JNICALL
Java_ru_qualby_aezakamiai_LlamaCppNative_nativeGenerate(
    JNIEnv * env,
    jclass,
    jlong ptr,
    jstring jprompt,
    jint max_tokens,
    jfloat temperature,
    jfloat top_p,
    jint top_k,
    jobject callback
) {
    if (ptr == 0 || !jprompt || !callback) return -1;
    auto * handle = reinterpret_cast<LlamaSessionHandle *>(ptr);
    std::lock_guard<std::mutex> lock(handle->mutex);
    if (!handle->ctx || !handle->model || !handle->vocab) return -1;

    handle->cancelled.store(false, std::memory_order_relaxed);
    llama_memory_clear(llama_get_memory(handle->ctx), true);

    std::string prompt = from_jstring(env, jprompt);
    int32_t max_prompt_tokens = handle->n_ctx - 64;
    if (max_prompt_tokens < 128) max_prompt_tokens = 128;

    // First query required token count
    int32_t n_prompt = -llama_tokenize(
        handle->vocab,
        prompt.c_str(),
        static_cast<int32_t>(prompt.size()),
        nullptr,
        0,
        true,
        true
    );
    if (n_prompt <= 0) {
        LOGE("Tokenization failed for prompt");
        return -2;
    }

    std::vector<llama_token> prompt_tokens(static_cast<size_t>(n_prompt));
    int32_t actual = llama_tokenize(
        handle->vocab,
        prompt.c_str(),
        static_cast<int32_t>(prompt.size()),
        prompt_tokens.data(),
        n_prompt,
        true,
        true
    );
    if (actual < 0) return -2;
    prompt_tokens.resize(static_cast<size_t>(actual));

    if (static_cast<int32_t>(prompt_tokens.size()) > max_prompt_tokens) {
        LOGE("Rendered prompt exceeds context budget");
        return -5;
    }

    // Prefill in n_batch chunks
    const int32_t batch_cap = handle->n_batch;
    for (int32_t offset = 0; offset < static_cast<int32_t>(prompt_tokens.size()); offset += batch_cap) {
        if (handle->cancelled.load(std::memory_order_relaxed)) {
            return 0;
        }
        int32_t chunk = static_cast<int32_t>(prompt_tokens.size()) - offset;
        if (chunk > batch_cap) chunk = batch_cap;
        llama_batch batch = llama_batch_get_one(prompt_tokens.data() + offset, chunk);
        int32_t rc = llama_decode(handle->ctx, batch);
        if (rc != 0) {
            if (handle->cancelled.load(std::memory_order_relaxed)) return 0;
            LOGE("Prefill llama_decode failed: %d", rc);
            return -3;
        }
    }

    // Build sampler chain
    llama_sampler_chain_params sparams = llama_sampler_chain_default_params();
    llama_sampler * smpl = llama_sampler_chain_init(sparams);
    if (temperature <= 0.01f) {
        llama_sampler_chain_add(smpl, llama_sampler_init_greedy());
    } else {
        if (top_k > 0) llama_sampler_chain_add(smpl, llama_sampler_init_top_k(top_k));
        if (top_p > 0.0f && top_p < 1.0f) llama_sampler_chain_add(smpl, llama_sampler_init_top_p(top_p, 1));
        llama_sampler_chain_add(smpl, llama_sampler_init_min_p(0.05f, 1));
        llama_sampler_chain_add(smpl, llama_sampler_init_temp(temperature));
        llama_sampler_chain_add(smpl, llama_sampler_init_dist(LLAMA_DEFAULT_SEED));
    }

    jclass cb_cls = env->GetObjectClass(callback);
    jmethodID on_token_mid = env->GetMethodID(cb_cls, "onToken", "(Ljava/lang/String;)Z");
    if (!on_token_mid) {
        llama_sampler_free(smpl);
        return -4;
    }

    int32_t available_gen = handle->n_ctx - static_cast<int32_t>(prompt_tokens.size()) - 4;
    int32_t limit = max_tokens > 0 ? max_tokens : 1024;
    if (available_gen < limit) limit = available_gen;
    if (limit < 16) limit = 16;

    std::string pending_utf8;
    int32_t generated = 0;
    char piece_buf[256];

    for (int32_t step = 0; step < limit; ++step) {
        if (handle->cancelled.load(std::memory_order_relaxed)) {
            break;
        }
        llama_token next_id = llama_sampler_sample(smpl, handle->ctx, -1);
        if (llama_vocab_is_eog(handle->vocab, next_id)) {
            break;
        }

        int32_t n_bytes = llama_token_to_piece(
            handle->vocab,
            next_id,
            piece_buf,
            static_cast<int32_t>(sizeof(piece_buf)),
            0,
            false
        );
        if (n_bytes < 0) {
            std::vector<char> big(static_cast<size_t>(-n_bytes) + 1);
            int32_t n2 = llama_token_to_piece(
                handle->vocab,
                next_id,
                big.data(),
                static_cast<int32_t>(big.size()),
                0,
                false
            );
            if (n2 > 0) pending_utf8.append(big.data(), static_cast<size_t>(n2));
        } else if (n_bytes > 0) {
            pending_utf8.append(piece_buf, static_cast<size_t>(n_bytes));
        }

        std::string ready = drain_valid_utf8(pending_utf8);
        if (!ready.empty()) {
            jstring jpiece = to_jstring(env, ready);
            jboolean keep_going = env->CallBooleanMethod(callback, on_token_mid, jpiece);
            env->DeleteLocalRef(jpiece);
            if (env->ExceptionCheck()) {
                env->ExceptionClear();
                break;
            }
            if (keep_going == JNI_FALSE) {
                handle->cancelled.store(true, std::memory_order_relaxed);
                break;
            }
        }

        generated += 1;

        llama_batch next_batch = llama_batch_get_one(&next_id, 1);
        int32_t rc = llama_decode(handle->ctx, next_batch);
        if (rc != 0) {
            if (!handle->cancelled.load(std::memory_order_relaxed)) {
                LOGW("Decode stopped at step %d: rc=%d", step, rc);
            }
            break;
        }
    }

    if (!pending_utf8.empty() && !handle->cancelled.load(std::memory_order_relaxed)) {
        jstring jpiece = to_jstring(env, pending_utf8);
        env->CallBooleanMethod(callback, on_token_mid, jpiece);
        env->DeleteLocalRef(jpiece);
        if (env->ExceptionCheck()) env->ExceptionClear();
    }

    llama_sampler_free(smpl);
    return generated;
}

} // extern "C"
