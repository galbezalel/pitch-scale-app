#ifndef PITCHSCALE_IOS_TIMELINE_PLAYER_H
#define PITCHSCALE_IOS_TIMELINE_PLAYER_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

void ios_st_init(uint32_t sample_rate);
void ios_st_set_enabled(int enabled);
void ios_st_set_semitones(float semitones);
void ios_st_set_output_latency(double seconds);
void ios_st_reset_timeline(void);
void ios_st_update_clock(double media_time, double wall_time, int is_paused, double playback_rate);
void ios_st_push_segment(
    double start_sec,
    double end_sec,
    double buffer_at_start_sec,
    double overlap_sec,
    double seg_sample_rate,
    const float* left,
    const float* right,
    uint32_t num_frames
);
void ios_st_render(float* out_left, float* out_right, uint32_t num_frames, double now_wall_time);

#ifdef __cplusplus
}
#endif

#endif // PITCHSCALE_IOS_TIMELINE_PLAYER_H
