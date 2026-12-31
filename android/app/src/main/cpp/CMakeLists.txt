cmake_minimum_required(VERSION 3.22)
project(remote_codex_speech LANGUAGES C CXX)

# Android installs an app with native code only where a library for that processor exists. Phones that are too slow for the
# voice model get an empty one, so everything except dictation still works there.
if(NOT ANDROID_ABI STREQUAL "arm64-v8a")
    file(WRITE "${CMAKE_BINARY_DIR}/empty.c" "")
    add_library(nospeech SHARED "${CMAKE_BINARY_DIR}/empty.c")
    return()
endif()

# transcribe.cpp (MIT) runs the voice model. Keep the version in step with ios/TranscribeCpp/Package.swift.
set(TRANSCRIBE_BUILD_SHARED ON)
set(TRANSCRIBE_BUILD_TESTS OFF)
set(TRANSCRIBE_BUILD_EXAMPLES OFF)
set(TRANSCRIBE_INSTALL OFF)
# One CPU module for each processor generation. The library loads the fastest one the phone supports.
set(TRANSCRIBE_GGML_BACKEND_DL ON)
set(GGML_CPU_ALL_VARIANTS ON)
set(CMAKE_POLICY_DEFAULT_CMP0077 NEW)

include(FetchContent)
FetchContent_Declare(transcribe
    URL https://github.com/handy-computer/transcribe.cpp/archive/refs/tags/v0.6.0.tar.gz
    URL_HASH SHA256=ae169b69f2406878d61401c2779f7ba33e7de9328b6703362add4aabfcb28253)
FetchContent_MakeAvailable(transcribe)
# v0.6.0 assumes it is the top-level CMake project when exporting headers.
target_include_directories(transcribe PUBLIC "${transcribe_SOURCE_DIR}/include")

add_library(speech SHARED speech.cpp)
target_compile_features(speech PRIVATE cxx_std_17)
target_link_libraries(speech PRIVATE transcribe)
