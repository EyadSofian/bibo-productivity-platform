// Package timelapse turns one employee's periodic screenshots for a day into a
// single smooth MP4 (ADR 0006).
//
// The pipeline is: plan the slides (title, screenshots, gaps) → render each
// slide to a fixed 1280×720 canvas with the capture time printed on it → stream
// raw frames, with eased cross-fades between slides, into ffmpeg's H.264
// encoder. Planning and rendering are pure Go and unit-tested; only the final
// encode needs the ffmpeg binary.
package timelapse

import (
	"time"
)

// Shot is one stored screenshot.
type Shot struct {
	Ts        int64
	Path      string // absolute path to the image file
	DisplayID *int
}

// SlideKind says what a slide shows.
type SlideKind int

const (
	SlideTitle SlideKind = iota
	SlideShots
	SlideGap
)

// Slide is one hold in the video. A screenshot slide carries every display
// captured at the same moment, shown side by side.
type Slide struct {
	Kind  SlideKind
	Shots []Shot
	At    time.Time // capture time for shots; gap start for gaps
	Until time.Time // gap end
}

// sameMoment groups captures of several displays taken in one capture pass.
const sameMoment = 20 * time.Second

// maxDisplays caps how many screens share one slide before they get too small to read.
const maxDisplays = 3

// Plan orders shots into slides. A pause between captures longer than gap
// becomes a gap slide, so the video shows that time passed instead of jumping.
func Plan(shots []Shot, gap time.Duration, loc *time.Location) []Slide {
	if len(shots) == 0 {
		return nil
	}
	slides := []Slide{{Kind: SlideTitle}}
	var cur *Slide
	var last time.Time
	for _, s := range shots {
		at := time.Unix(s.Ts, 0).In(loc)
		if cur != nil && at.Sub(cur.At) <= sameMoment && len(cur.Shots) < maxDisplays && !hasDisplay(cur.Shots, s.DisplayID) {
			cur.Shots = append(cur.Shots, s)
			last = at
			continue
		}
		if !last.IsZero() && at.Sub(last) > gap {
			slides = append(slides, Slide{Kind: SlideGap, At: last, Until: at})
		}
		slides = append(slides, Slide{Kind: SlideShots, Shots: []Shot{s}, At: at})
		cur = &slides[len(slides)-1]
		last = at
	}
	return slides
}

func hasDisplay(shots []Shot, id *int) bool {
	if id == nil {
		return false
	}
	for _, s := range shots {
		if s.DisplayID != nil && *s.DisplayID == *id {
			return true
		}
	}
	return false
}

// GapFor picks the pause that counts as a gap: three missed captures, and never
// less than 20 minutes, so one dropped upload does not interrupt the video.
func GapFor(interval time.Duration) time.Duration {
	g := 3 * interval
	if g < 20*time.Minute {
		g = 20 * time.Minute
	}
	return g
}

// Timing controls how long each slide is on screen.
type Timing struct {
	FPS   int
	Hold  time.Duration // a screenshot fully visible
	Fade  time.Duration // cross-fade into the next slide
	Title time.Duration // title and gap cards
}

// DefaultTiming gives one and a half seconds per screenshot (1.2 s still plus
// a 0.3 s cross-fade): a 9-hour day at a 5-minute interval (≈108 shots) plays
// in about two and three-quarter minutes.
var DefaultTiming = Timing{FPS: 30, Hold: 1200 * time.Millisecond, Fade: 300 * time.Millisecond, Title: 1500 * time.Millisecond}

func (t Timing) frames(d time.Duration) int {
	n := int(d * time.Duration(t.FPS) / time.Second)
	if n < 1 {
		n = 1
	}
	return n
}

// holdFrames is how many frames a slide stays still before fading out.
func (t Timing) holdFrames(s Slide) int {
	if s.Kind == SlideShots {
		return t.frames(t.Hold)
	}
	return t.frames(t.Title)
}

// TotalFrames is the length of the whole video in frames.
func (t Timing) TotalFrames(slides []Slide) int {
	n := 0
	for i, s := range slides {
		n += t.holdFrames(s)
		if i < len(slides)-1 {
			n += t.frames(t.Fade)
		}
	}
	return n
}

// TimelineEntry marks where a screenshot slide starts in the video.
type TimelineEntry struct {
	TMs int64 // video offset in milliseconds of the slide's first fully visible frame
	Ts  int64 // unix seconds of the screenshot(s) the slide shows
}

// Timeline lists, for every screenshot slide, the moment it becomes fully
// visible in the video (the end of the cross-fade into it) and its capture
// time. Title and gap cards are skipped. It walks the same frame layout as
// writeFrames — each slide's hold, then a fade between slides — so it is exact
// for a video encoded from the same slides and timing.
//
// TMs is rounded up to the next whole millisecond, so seeking a player to TMs
// lands on that frame rather than on the last frame of the fade before it.
func (t Timing) Timeline(slides []Slide) []TimelineEntry {
	out := []TimelineEntry{}
	frame := 0 // index of the current slide's first hold frame
	fade := t.frames(t.Fade)
	for i, s := range slides {
		if i > 0 {
			frame += fade
		}
		if s.Kind == SlideShots {
			out = append(out, TimelineEntry{TMs: t.frameMS(frame), Ts: s.At.Unix()})
		}
		frame += t.holdFrames(s)
	}
	return out
}

// frameMS is the start of frame n in whole milliseconds, rounded up.
func (t Timing) frameMS(n int) int64 {
	return (int64(n)*1000 + int64(t.FPS) - 1) / int64(t.FPS)
}
