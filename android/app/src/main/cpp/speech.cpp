#include <jni.h>

#include <algorithm>
#include <string>
#include <thread>
#include <vector>

#include "transcribe.h"

namespace {

struct Speech {
    transcribe_model * model = nullptr;
    transcribe_session * session = nullptr;
    ~Speech() {
        transcribe_session_free(session);
        transcribe_model_free(model);
    }
};

bool ok(JNIEnv * env, transcribe_status status) {
    if (status == TRANSCRIBE_OK) return true;
    env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), transcribe_status_string(status));
    return false;
}

}  // namespace

extern "C" JNIEXPORT jlong JNICALL Java_com_thegp_remotecodex_SpeechModel_open(JNIEnv * env, jclass, jstring file) {
    if (!ok(env, transcribe_init_backends_default())) return 0;
    transcribe_model_load_params load;
    transcribe_model_load_params_init(&load);
    load.backend = TRANSCRIBE_BACKEND_CPU;
    transcribe_session_params options;
    transcribe_session_params_init(&options);
    // Phones pair a few fast cores with slow ones. Using them all makes the fast ones wait.
    options.n_threads = std::clamp(static_cast<int>(std::thread::hardware_concurrency()) / 2, 1, 4);
    auto * speech = new Speech;
    const char * path = env->GetStringUTFChars(file, nullptr);
    const auto loaded = transcribe_model_load_file(path, &load, &speech->model);
    env->ReleaseStringUTFChars(file, path);
    if (!ok(env, loaded) || !ok(env, transcribe_session_init(speech->model, &options, &speech->session))) {
        delete speech;
        return 0;
    }
    return reinterpret_cast<jlong>(speech);
}

/** Returns UTF-8 bytes: NewStringUTF expects a different encoding for characters outside the basic plane. */
extern "C" JNIEXPORT jbyteArray JNICALL Java_com_thegp_remotecodex_SpeechModel_write(JNIEnv * env, jclass, jlong handle, jfloatArray samples) {
    auto * speech = reinterpret_cast<Speech *>(handle);
    std::vector<float> pcm(env->GetArrayLength(samples));
    env->GetFloatArrayRegion(samples, 0, static_cast<jsize>(pcm.size()), pcm.data());
    transcribe_run_params run;
    transcribe_run_params_init(&run);
    run.timestamps = TRANSCRIBE_TIMESTAMPS_NONE;
    run.transcript_style = TRANSCRIBE_TRANSCRIPT_STYLE_CLEAN;
    const auto status = transcribe_run(speech->session, pcm.data(), static_cast<int>(pcm.size()), &run);
    // A cut-off result still holds everything written so far.
    if (status != TRANSCRIBE_ERR_OUTPUT_TRUNCATED && !ok(env, status)) return nullptr;
    const std::string text = transcribe_full_text(speech->session);
    jbyteArray bytes = env->NewByteArray(static_cast<jsize>(text.size()));
    if (bytes) env->SetByteArrayRegion(bytes, 0, static_cast<jsize>(text.size()), reinterpret_cast<const jbyte *>(text.data()));
    return bytes;
}

extern "C" JNIEXPORT void JNICALL Java_com_thegp_remotecodex_SpeechModel_close(JNIEnv *, jclass, jlong handle) {
    delete reinterpret_cast<Speech *>(handle);
}
