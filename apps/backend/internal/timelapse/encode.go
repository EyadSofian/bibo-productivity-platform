package timelapse

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// Encoder writes frames into an H.264 MP4 through ffmpeg.
type Encoder struct {
	FFmpeg string // path to the ffmpeg binary
	CRF    int    // x264 quality: lower is better and larger; 23–28 suits screen content
	Preset string // x264 speed preset
}

// DefaultEncoder suits a small shared server: veryfast keeps a whole day under a
// minute of CPU, and CRF 25 keeps text sharp at a few MB per day.
var DefaultEncoder = Encoder{FFmpeg: "ffmpeg", CRF: 25, Preset: "veryfast"}

// Available reports whether the ffmpeg binary can be found.
func (e Encoder) Available() bool {
	_, err := exec.LookPath(e.FFmpeg)
	return err == nil
}

func (e Encoder) args(fps int, out string) []string {
	return []string{
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "rawvideo", "-pix_fmt", "rgba",
		"-s", fmt.Sprintf("%dx%d", Width, Height),
		"-r", strconv.Itoa(fps),
		"-i", "pipe:0",
		"-an",
		"-c:v", "libx264", "-preset", e.Preset, "-crf", strconv.Itoa(e.CRF),
		// yuv420p plays in every browser; +faststart puts the index first so
		// playback starts before the whole file arrives.
		"-pix_fmt", "yuv420p", "-movflags", "+faststart",
		"-f", "mp4", out,
	}
}

// Encode renders every slide and writes the finished MP4 to out. Slides are
// rendered one at a time; at most two are held in memory, for the cross-fade.
func (e Encoder) Encode(ctx context.Context, slides []Slide, r *renderer, t Timing, out string) (time.Duration, error) {
	if len(slides) == 0 {
		return 0, errors.New("timelapse: nothing to encode")
	}
	cmd := exec.CommandContext(ctx, e.FFmpeg, e.args(t.FPS, out)...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return 0, err
	}
	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("start ffmpeg: %w", err)
	}

	frames, writeErr := writeFrames(stdin, slides, r, t)
	closeErr := stdin.Close()
	waitErr := cmd.Wait()
	if waitErr != nil {
		return 0, fmt.Errorf("ffmpeg: %w: %s", waitErr, tail(stderr.String()))
	}
	if writeErr != nil {
		return 0, writeErr
	}
	if closeErr != nil {
		return 0, closeErr
	}
	return time.Duration(frames) * time.Second / time.Duration(t.FPS), nil
}

// writeFrames streams raw RGBA frames: each slide held still, then an eased
// cross-fade into the next. It returns the number of frames written.
func writeFrames(w io.Writer, slides []Slide, r *renderer, t Timing) (int, error) {
	cur := r.Render(slides[0])
	mix := image.NewRGBA(cur.Bounds())
	fade := t.frames(t.Fade)
	n := 0
	for i := range slides {
		for k := 0; k < t.holdFrames(slides[i]); k++ {
			if _, err := w.Write(cur.Pix); err != nil {
				return n, err
			}
			n++
		}
		if i == len(slides)-1 {
			break
		}
		next := r.Render(slides[i+1])
		for k := 1; k <= fade; k++ {
			blend(mix, cur, next, ease(float64(k)/float64(fade+1)))
			if _, err := w.Write(mix.Pix); err != nil {
				return n, err
			}
			n++
		}
		cur = next
	}
	return n, nil
}

func tail(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 400 {
		s = s[len(s)-400:]
	}
	return s
}
