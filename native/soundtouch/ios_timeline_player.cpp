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
    // The native renderer is the only audible output for captured streams (the web player
    // plays a silent copy), so it is enabled by default; "engine off" simply means 0 semitones.
    std::atomic<bool> enabled{true};
    std::atomic<float> targetSemitones{0.0f};
    std::atomic<uint64_t> generation{1};
    std::atomic<double> outputLatency{0.0};

    // Clock snapshot from JS, published with a seqlock so the render thread never reads a torn pair.
    std::atomic<uint32_t> clockSeq{0};
    std::atomic<double> jsMediaTime{0.0};
    std::atomic<double> jsWallTime{0.0};
    std::atomic<bool> jsPaused{true};
    std::atomic<double> jsRate{1.0};
    std::atomic<bool> hasClock{false};
    std::atomic<bool> resyncRequested{false};
    std::atomic<bool> unpauseCheck{false};

    // Clock-writer private state (only touched by ios_st_update_clock / ios_st_reset_timeline on the main thread)
    double lastClockMedia = 0.0;
    double lastClockWall = 0.0;
    double lastClockRate = 1.0;
    bool lastClockPaused = true;
    bool lastClockValid = false;

    // Audio render-thread private state (never touched outside ios_st_render)
    SoundTouch st;
    float appliedSemitones = 0.0f;
    float appliedTempo = 1.0f;
    uint32_t appliedSR = 0;
    uint64_t renderedGen = 0;
    double playheadSec = 0.0;
    bool playheadReady = false;
    size_t cachedIdx = 0;
    double driftLP = 0.0;
    uint32_t fadeInRemaining = 0;
    double snapMedia = 0.0;
    double snapWall = 0.0;
    double snapRate = 1.0;
    bool snapPaused = true;

    static constexpr size_t kFifoCap = 65536; // power of 2 (~1.48s stereo capacity)
    static constexpr size_t kFifoMask = kFifoCap - 1;
    // Target 4096 frames (~93ms) of pre-rendered SoundTouch output cushion so try_lock()
    // never starves the CoreAudio thread while a background decode inserts a segment.
    static constexpr size_t kTargetCushionFrames = 4096;
    static constexpr uint32_t kFadeFrames = 256;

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

    void loadClockSnapshot() {
        for (int attempt = 0; attempt < 3; ++attempt) {
            uint32_t s1 = clockSeq.load(std::memory_order_acquire);
            if (s1 & 1u) continue;
            double m = jsMediaTime.load(std::memory_order_relaxed);
            double w = jsWallTime.load(std::memory_order_relaxed);
            double r = jsRate.load(std::memory_order_relaxed);
            bool p = jsPaused.load(std::memory_order_relaxed);
            std::atomic_thread_fence(std::memory_order_acquire);
            uint32_t s2 = clockSeq.load(std::memory_order_relaxed);
            if (s1 == s2) {
                snapMedia = m;
                snapWall = w;
                snapRate = r;
                snapPaused = p;
                return;
            }
        }
        // Writer busy: keep the previous snapshot (never spin on the real-time thread)
    }

    void setTempoIfNeeded(float tempo) {
        if (tempo != appliedTempo) {
            appliedTempo = tempo;
            st.setTempo(tempo);
        }
    }

    void hardResync(double targetTime) {
        playheadSec = targetTime;
        playheadReady = true;
        clearFifo();
        st.clear();
        driftLP = 0.0;
        setTempoIfNeeded(1.0f);
        fadeInRemaining = kFadeFrames;
    }

    static void writeSilence(float* outL, float* outR, uint32_t numFrames) {
        std::memset(outL, 0, numFrames * sizeof(float));
        std::memset(outR, 0, numFrames * sizeof(float));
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

        loadClockSnapshot();

        if (!enabled.load(std::memory_order_relaxed) ||
            !hasClock.load(std::memory_order_acquire) ||
            snapPaused) {
            // Keep FIFO + SoundTouch state intact: on resume the buffered audio is exactly
            // the audio right after the pause point (verified by the unpause drift check below).
            writeSilence(outL, outR, numFrames);
            return;
        }

        const double rate = snapRate;
        // Audio rendered now is heard after the hardware output latency (e.g. ~150ms on AirPods),
        // so render the media time that will be current at that moment.
        const double latency = outputLatency.load(std::memory_order_relaxed);
        const double elapsed = std::max(0.0, (nowWallTime + latency) - snapWall);
        const double targetTime = snapMedia + elapsed * rate;

        // Total buffered latency = FIFO frames + SoundTouch internal pipeline frames
        const double stInternalFrames = static_cast<double>(st.numSamples() + st.numUnprocessedSamples());
        const double pipelineDelaySec = (static_cast<double>(fifoAvailable()) + stInternalFrames) / static_cast<double>(sr);
        const double drift = targetTime - (playheadSec - pipelineDelaySec);

        const bool resyncFlag = resyncRequested.exchange(false, std::memory_order_acq_rel);
        const bool unpauseFlag = unpauseCheck.exchange(false, std::memory_order_acq_rel);
        bool needResync = !playheadReady || resyncFlag || std::fabs(drift) > 0.5;
        if (unpauseFlag && std::fabs(drift) > 0.08) {
            needResync = true;
        }

        if (needResync) {
            hardResync(targetTime);
        } else {
            // Low-pass the drift so message-delivery jitter never causes audible corrections
            driftLP += (drift - driftLP) * 0.05;
        }

        const bool bypass = (std::fabs(appliedSemitones) < 0.01f);
        double corr = 0.0;
        if (std::fabs(driftLP) > 0.03) {
            corr = driftLP * 0.25;
        }

        // Non-blocking try_lock on real-time thread: if decode thread holds segMutex briefly,
        // we simply consume from our 93ms FIFO cushion without blocking CoreAudio!
        if (segMutex.try_lock()) {
            if (!segments.empty()) {
                const size_t wantInFifo = std::max<size_t>(numFrames + 512, kTargetCushionFrames);

                if (bypass) {
                    setTempoIfNeeded(1.0f);
                    // Tiny (<0.3%) varispeed nudge keeps long-term sync without audible pitch change
                    const double nudge = std::max(-0.003, std::min(0.003, corr * 0.4));
                    const double dt = rate * (1.0 + nudge) / static_cast<double>(sr);
                    while (fifoAvailable() < wantInFifo) {
                        float l = 0.0f, r = 0.0f;
                        readTimelineLocked(playheadSec, l, r);
                        pushFifoF32(l, r);
                        playheadSec += dt;
                    }
                } else {
                    // Correct drift via SoundTouch tempo (WSOLA) so pitch is never affected
                    float desiredTempo = 1.0f;
                    if (corr != 0.0) {
                        desiredTempo = static_cast<float>(1.0 + std::max(-0.015, std::min(0.015, corr)));
                    }
                    if (std::fabs(desiredTempo - appliedTempo) > 0.0015f ||
                        (desiredTempo == 1.0f && appliedTempo != 1.0f)) {
                        setTempoIfNeeded(desiredTempo);
                    }

                    const double dt = rate / static_cast<double>(sr);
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

        const size_t avail = fifoAvailable();
        const uint32_t toPop = static_cast<uint32_t>(std::min<size_t>(numFrames, avail));
        constexpr float invFade = 1.0f / static_cast<float>(kFadeFrames);
        for (uint32_t i = 0; i < toPop; ++i) {
            size_t idx = (fifoRead + i) & kFifoMask;
            float g = 1.0f;
            if (fadeInRemaining > 0) {
                g = 1.0f - static_cast<float>(fadeInRemaining) * invFade;
                --fadeInRemaining;
            }
            outL[i] = fifoL[idx] * g;
            outR[i] = fifoR[idx] * g;
        }
        fifoRead += toPop;

        if (toPop < numFrames) {
            std::memset(outL + toPop, 0, (numFrames - toPop) * sizeof(float));
            std::memset(outR + toPop, 0, (numFrames - toPop) * sizeof(float));
            // Fade back in after an underrun instead of clicking
            fadeInRemaining = kFadeFrames;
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

void ios_st_set_output_latency(double seconds) {
    double clamped = std::max(0.0, std::min(0.5, seconds));
    gIosPlayer.outputLatency.store(clamped, std::memory_order_relaxed);
}

void ios_st_reset_timeline(void) {
    std::lock_guard<std::mutex> lock(gIosPlayer.segMutex);
    gIosPlayer.segments.clear();
    gIosPlayer.cachedIdx = 0;
    gIosPlayer.hasClock.store(false, std::memory_order_relaxed);
    gIosPlayer.lastClockValid = false;
    gIosPlayer.generation.fetch_add(1, std::memory_order_release);
}

void ios_st_update_clock(double media_time, double wall_time, int is_paused, double playback_rate) {
    auto& p = gIosPlayer;
    const bool paused = is_paused != 0;
    const double rate = playback_rate > 0.1 ? playback_rate : 1.0;

    // Detect resume-from-pause / stall and user seeks so the renderer re-locks immediately
    if (p.lastClockValid) {
        if (p.lastClockPaused && !paused) {
            p.unpauseCheck.store(true, std::memory_order_release);
        } else if (!p.lastClockPaused && !paused) {
            const double predicted = p.lastClockMedia + (wall_time - p.lastClockWall) * p.lastClockRate;
            if (std::fabs(media_time - predicted) > 0.6) {
                p.resyncRequested.store(true, std::memory_order_release);
            }
        }
    }
    p.lastClockMedia = media_time;
    p.lastClockWall = wall_time;
    p.lastClockRate = rate;
    p.lastClockPaused = paused;
    p.lastClockValid = true;

    // Seqlock publish
    const uint32_t s = p.clockSeq.load(std::memory_order_relaxed);
    p.clockSeq.store(s + 1, std::memory_order_relaxed);
    std::atomic_thread_fence(std::memory_order_release);
    p.jsMediaTime.store(media_time, std::memory_order_relaxed);
    p.jsWallTime.store(wall_time, std::memory_order_relaxed);
    p.jsPaused.store(paused, std::memory_order_relaxed);
    p.jsRate.store(rate, std::memory_order_relaxed);
    p.clockSeq.store(s + 2, std::memory_order_release);
    p.hasClock.store(true, std::memory_order_release);

    std::lock_guard<std::mutex> lock(p.segMutex);
    if (p.segments.size() > 24) {
        auto& segs = p.segments;
        segs.erase(
            std::remove_if(segs.begin(), segs.end(), [media_time](const std::shared_ptr<PcmSegment>& s) {
                return s->endSec < media_time - 25.0 || s->startSec > media_time + 180.0;
            }),
            segs.end()
        );
        p.cachedIdx = 0;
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

    std::vector<std::shared_ptr<PcmSegment>> evicted;
    {
        std::lock_guard<std::mutex> lock(gIosPlayer.segMutex);
        auto& segs = gIosPlayer.segments;
        for (auto it = segs.begin(); it != segs.end();) {
            if ((*it)->startSec < end_sec - 0.02 && (*it)->endSec > start_sec + 0.02) {
                evicted.push_back(std::move(*it));
                it = segs.erase(it);
            } else {
                ++it;
            }
        }
        segs.push_back(std::move(seg));
        std::sort(segs.begin(), segs.end(), [](const std::shared_ptr<PcmSegment>& a, const std::shared_ptr<PcmSegment>& b) {
            return a->startSec < b->startSec;
        });
        gIosPlayer.cachedIdx = 0;
    }
    // `evicted` PCM buffers (~3.5MB each) are freed here, outside the lock
}

void ios_st_render(float* out_left, float* out_right, uint32_t num_frames, double now_wall_time) {
    gIosPlayer.render(out_left, out_right, num_frames, now_wall_time);
}

} // extern "C"
