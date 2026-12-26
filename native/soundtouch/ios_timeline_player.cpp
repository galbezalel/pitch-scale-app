#include "ios_timeline_player.h"
#include "SoundTouch.h"
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <memory>
#include <mutex>
#include <vector>

using namespace soundtouch;

namespace {

struct PcmSegment {
    double startSec;
    double endSec;
    double bufferAtStartSec;
    double overlapSec;
    double sampleRate;
    std::vector<float> left;
    std::vector<float> right;
};

class IosTimelinePlayer {
public:
    std::mutex segMutex;
    std::vector<std::shared_ptr<PcmSegment>> segments;

    std::atomic<uint32_t> engineSR{44100};
    std::atomic<bool> enabled{false};
    std::atomic<float> targetSemitones{0.0f};
    std::atomic<uint64_t> generation{1};

    // Clock snapshots from JS
    std::atomic<double> jsMediaTime{0.0};
    std::atomic<double> jsWallTime{0.0};
    std::atomic<bool> jsPaused{true};
    std::atomic<double> jsRate{1.0};
    std::atomic<bool> hasClock{false};

    // Audio render-thread private state (never touched outside ios_st_render)
    SoundTouch st;
    float appliedSemitones = 0.0f;
    uint32_t appliedSR = 0;
    uint64_t renderedGen = 0;
    double playheadSec = 0.0;
    bool playheadReady = false;
    size_t cachedIdx = 0;

    static constexpr size_t kFifoCap = 65536; // power of 2 (~1.48s stereo capacity)
    static constexpr size_t kFifoMask = kFifoCap - 1;
    // Target 4096 frames (~93ms) of pre-rendered SoundTouch output cushion so try_lock()
    // never starves the CoreAudio thread while a background decode inserts a segment.
    static constexpr size_t kTargetCushionFrames = 4096;

    std::vector<float> fifoL;
    std::vector<float> fifoR;
    size_t fifoRead = 0;
    size_t fifoWrite = 0;
    std::vector<int16_t> inI16;
    std::vector<int16_t> outI16;

    IosTimelinePlayer()
        : fifoL(kFifoCap, 0.0f),
          fifoR(kFifoCap, 0.0f),
          inI16(1024 * 2, 0),
          outI16(8192 * 2, 0) {
        st.setSampleRate(44100);
        st.setChannels(2);
        st.setPitchSemiTones(0.0f);
        // Low-latency, smooth musical WSOLA settings matching Android
        st.setSetting(SETTING_USE_QUICKSEEK, 0);
        st.setSetting(SETTING_USE_AA_FILTER, 1);
    }

    size_t fifoAvailable() const {
        return fifoWrite - fifoRead;
    }

    void clearFifo() {
        fifoRead = 0;
        fifoWrite = 0;
    }

    void pushFifoI16(const int16_t* src, uint32_t frames) {
        constexpr float invScale = 1.0f / 32768.0f;
        for (uint32_t i = 0; i < frames; ++i) {
            size_t idx = (fifoWrite + i) & kFifoMask;
            fifoL[idx] = static_cast<float>(src[i * 2]) * invScale;
            fifoR[idx] = static_cast<float>(src[i * 2 + 1]) * invScale;
        }
        fifoWrite += frames;
    }

    void pushFifoF32(float l, float r) {
        size_t idx = fifoWrite & kFifoMask;
        fifoL[idx] = l;
        fifoR[idx] = r;
        fifoWrite++;
    }

    static inline bool sampleSeg(const PcmSegment& seg, double timeSec, float& outL, float& outR) {
        double localSec = (timeSec - seg.startSec) + seg.bufferAtStartSec;
        double pos = localSec * seg.sampleRate;
        if (pos < 0.0) return false;
        size_t idx = static_cast<size_t>(pos);
        size_t n = seg.left.size();
        if (idx >= n) return false;
        float frac = static_cast<float>(pos - static_cast<double>(idx));
        size_t idx1 = (idx + 1 < n) ? (idx + 1) : idx;
        const float* lPtr = seg.left.data();
        const float* rPtr = seg.right.data();
        outL = lPtr[idx] * (1.0f - frac) + lPtr[idx1] * frac;
        outR = rPtr[idx] * (1.0f - frac) + rPtr[idx1] * frac;
        return true;
    }

    inline void readTimelineLocked(double timeSec, float& outL, float& outR) {
        size_t n = segments.size();
        if (n == 0) {
            outL = 0.0f;
            outR = 0.0f;
            return;
        }

        int hit = -1;
        if (cachedIdx < n) {
            const auto& c = *segments[cachedIdx];
            if (timeSec >= c.startSec && timeSec < c.endSec) {
                hit = static_cast<int>(cachedIdx);
            } else if (cachedIdx + 1 < n) {
                const auto& cNext = *segments[cachedIdx + 1];
                if (timeSec >= cNext.startSec && timeSec < cNext.endSec) {
                    cachedIdx++;
                    hit = static_cast<int>(cachedIdx);
                }
            }
        }

        if (hit < 0) {
            for (size_t i = 0; i < n; ++i) {
                const auto& s = *segments[i];
                if (timeSec >= s.startSec && timeSec < s.endSec) {
                    cachedIdx = i;
                    hit = static_cast<int>(i);
                    break;
                }
            }
        }

        // Bridge any sub-millisecond MP4 tfdt timestamp gap using next segment's warmed-up overlap prefix
        if (hit < 0) {
            for (size_t i = 0; i < n; ++i) {
                const auto& s = *segments[i];
                if (s.overlapSec > 0.0 && timeSec >= s.startSec - s.overlapSec && timeSec < s.endSec) {
                    cachedIdx = i;
                    hit = static_cast<int>(i);
                    break;
                }
            }
        }

        if (hit < 0) {
            outL = 0.0f;
            outR = 0.0f;
            return;
        }

        const PcmSegment& seg = *segments[static_cast<size_t>(hit)];
        float l0 = 0.0f, r0 = 0.0f;
        if (!sampleSeg(seg, timeSec, l0, r0)) {
            outL = 0.0f;
            outR = 0.0f;
            return;
        }

        // Smooth 20ms crossfade into next contiguous segment
        if (static_cast<size_t>(hit + 1) < n) {
            const PcmSegment& nextSeg = *segments[static_cast<size_t>(hit + 1)];
            double ov = nextSeg.overlapSec;
            if (ov > 0.002 && timeSec >= nextSeg.startSec - ov && timeSec < nextSeg.startSec) {
                float l1 = 0.0f, r1 = 0.0f;
                if (sampleSeg(nextSeg, timeSec, l1, r1)) {
                    float alpha = static_cast<float>((timeSec - (nextSeg.startSec - ov)) / ov);
                    outL = l0 * (1.0f - alpha) + l1 * alpha;
                    outR = r0 * (1.0f - alpha) + r1 * alpha;
                    return;
                }
            }
        }

        outL = l0;
        outR = r0;
    }

    void render(float* outL, float* outR, uint32_t numFrames, double nowWallTime) {
        if (!outL || !outR || numFrames == 0) return;

        uint32_t sr = engineSR.load(std::memory_order_relaxed);
        if (sr != appliedSR) {
            appliedSR = sr;
            st.setSampleRate(sr);
            clearFifo();
            st.clear();
        }

        uint64_t gen = generation.load(std::memory_order_acquire);
        if (gen != renderedGen) {
            renderedGen = gen;
            playheadReady = false;
            clearFifo();
            st.clear();
        }

        float desiredSt = targetSemitones.load(std::memory_order_relaxed);
        if (std::fabs(desiredSt - appliedSemitones) > 0.001f) {
            appliedSemitones = desiredSt;
            st.setPitchSemiTones(desiredSt);
        }

        if (!enabled.load(std::memory_order_relaxed) ||
            jsPaused.load(std::memory_order_relaxed) ||
            !hasClock.load(std::memory_order_relaxed)) {
            std::memset(outL, 0, numFrames * sizeof(float));
            std::memset(outR, 0, numFrames * sizeof(float));
            return;
        }

        double rate = jsRate.load(std::memory_order_relaxed);
        double elapsed = std::max(0.0, nowWallTime - jsWallTime.load(std::memory_order_relaxed));
        double targetTime = jsMediaTime.load(std::memory_order_relaxed) + elapsed * rate;

        // Total buffered latency = FIFO frames + SoundTouch internal pipeline frames
        double stInternalFrames = static_cast<double>(st.numSamples() + st.numUnprocessedSamples());
        double pipelineDelaySec = (static_cast<double>(fifoAvailable()) + stInternalFrames) / static_cast<double>(sr);
        double audibleTime = playheadSec - pipelineDelaySec;
        double drift = targetTime - audibleTime;

        // Only snap on initial playback start or an actual user seek (> 1.2s jump).
        // During normal continuous playback, advance monotonically at exact hardware sample clock!
        if (!playheadReady || std::fabs(drift) > 1.2) {
            playheadSec = targetTime;
            playheadReady = true;
            clearFifo();
            st.clear();
        }

        // Non-blocking try_lock on real-time thread: if decode thread holds segMutex for ~0.05ms,
        // we simply consume from our 93ms FIFO cushion without blocking CoreAudio!
        if (segMutex.try_lock()) {
            if (!segments.empty()) {
                const double dt = rate / static_cast<double>(sr);
                const size_t wantInFifo = std::max<size_t>(numFrames + 512, kTargetCushionFrames);
                const bool bypass = (std::fabs(appliedSemitones) < 0.01f);

                if (bypass) {
                    while (fifoAvailable() < wantInFifo) {
                        float l = 0.0f, r = 0.0f;
                        readTimelineLocked(playheadSec, l, r);
                        pushFifoF32(l, r);
                        playheadSec += dt;
                    }
                } else {
                    constexpr uint32_t kChunk = 512;
                    int maxIters = 12;
                    while (fifoAvailable() < wantInFifo && maxIters-- > 0) {
                        for (uint32_t i = 0; i < kChunk; ++i) {
                            float l = 0.0f, r = 0.0f;
                            readTimelineLocked(playheadSec, l, r);
                            l = std::max(-1.0f, std::min(1.0f, l));
                            r = std::max(-1.0f, std::min(1.0f, r));
                            inI16[i * 2] = static_cast<int16_t>(l * 32767.0f);
                            inI16[i * 2 + 1] = static_cast<int16_t>(r * 32767.0f);
                            playheadSec += dt;
                        }
                        st.putSamples(inI16.data(), kChunk);
                        uint32_t rec = st.receiveSamples(outI16.data(), 4096);
                        while (rec > 0) {
                            pushFifoI16(outI16.data(), rec);
                            rec = st.receiveSamples(outI16.data(), 4096);
                        }
                    }
                }
            }
            segMutex.unlock();
        }

        size_t avail = fifoAvailable();
        uint32_t toPop = static_cast<uint32_t>(std::min<size_t>(numFrames, avail));
        for (uint32_t i = 0; i < toPop; ++i) {
            size_t idx = (fifoRead + i) & kFifoMask;
            outL[i] = fifoL[idx];
            outR[i] = fifoR[idx];
        }
        fifoRead += toPop;

        if (toPop < numFrames) {
            std::memset(outL + toPop, 0, (numFrames - toPop) * sizeof(float));
            std::memset(outR + toPop, 0, (numFrames - toPop) * sizeof(float));
        }
    }
};

IosTimelinePlayer gIosPlayer;

} // namespace

extern "C" {

void ios_st_init(uint32_t sample_rate) {
    if (sample_rate >= 8000 && sample_rate <= 192000) {
        gIosPlayer.engineSR.store(sample_rate, std::memory_order_relaxed);
    }
}

void ios_st_set_enabled(int enabled) {
    gIosPlayer.enabled.store(enabled != 0, std::memory_order_relaxed);
}

void ios_st_set_semitones(float semitones) {
    gIosPlayer.targetSemitones.store(semitones, std::memory_order_relaxed);
}

void ios_st_reset_timeline(void) {
    std::lock_guard<std::mutex> lock(gIosPlayer.segMutex);
    gIosPlayer.segments.clear();
    gIosPlayer.cachedIdx = 0;
    gIosPlayer.hasClock.store(false, std::memory_order_relaxed);
    gIosPlayer.generation.fetch_add(1, std::memory_order_release);
}

void ios_st_update_clock(double media_time, double wall_time, int is_paused, double playback_rate) {
    gIosPlayer.jsMediaTime.store(media_time, std::memory_order_relaxed);
    gIosPlayer.jsWallTime.store(wall_time, std::memory_order_relaxed);
    gIosPlayer.jsPaused.store(is_paused != 0, std::memory_order_relaxed);
    gIosPlayer.jsRate.store(playback_rate > 0.1 ? playback_rate : 1.0, std::memory_order_relaxed);
    gIosPlayer.hasClock.store(true, std::memory_order_release);

    std::lock_guard<std::mutex> lock(gIosPlayer.segMutex);
    if (gIosPlayer.segments.size() > 24) {
        auto& segs = gIosPlayer.segments;
        segs.erase(
            std::remove_if(segs.begin(), segs.end(), [media_time](const std::shared_ptr<PcmSegment>& s) {
                return s->endSec < media_time - 25.0 || s->startSec > media_time + 180.0;
            }),
            segs.end()
        );
        gIosPlayer.cachedIdx = 0;
    }
}

void ios_st_push_segment(
    double start_sec,
    double end_sec,
    double buffer_at_start_sec,
    double overlap_sec,
    double seg_sample_rate,
    const float* left,
    const float* right,
    uint32_t num_frames
) {
    if (!left || !right || num_frames == 0 || end_sec <= start_sec) return;
    auto seg = std::make_shared<PcmSegment>();
    seg->startSec = start_sec;
    seg->endSec = end_sec;
    seg->bufferAtStartSec = buffer_at_start_sec;
    seg->overlapSec = overlap_sec;
    seg->sampleRate = seg_sample_rate;
    seg->left.assign(left, left + num_frames);
    seg->right.assign(right, right + num_frames);

    std::lock_guard<std::mutex> lock(gIosPlayer.segMutex);
    auto& segs = gIosPlayer.segments;
    segs.erase(
        std::remove_if(segs.begin(), segs.end(), [start_sec, end_sec](const std::shared_ptr<PcmSegment>& ex) {
            return ex->startSec < end_sec - 0.02 && ex->endSec > start_sec + 0.02;
        }),
        segs.end()
    );
    segs.push_back(std::move(seg));
    std::sort(segs.begin(), segs.end(), [](const std::shared_ptr<PcmSegment>& a, const std::shared_ptr<PcmSegment>& b) {
        return a->startSec < b->startSec;
    });
    gIosPlayer.cachedIdx = 0;
}

void ios_st_render(float* out_left, float* out_right, uint32_t num_frames, double now_wall_time) {
    gIosPlayer.render(out_left, out_right, num_frames, now_wall_time);
}

} // extern "C"
