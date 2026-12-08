package timelapse

import (
	"context"
	"image"
	"image/color"
	"image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

var cairo = func() *time.Location {
	l, err := time.LoadLocation("Africa/Cairo")
	if err != nil {
		panic(err)
	}
	return l
}()

func at(hh, mm int) int64 {
	return time.Date(2026, 12, 6, hh, mm, 0, 0, cairo).Unix()
}

func ip(n int) *int { return &n }

func TestPlanAddsTitleShotsAndGaps(t *testing.T) {
	shots := []Shot{
		{Ts: at(9, 0)}, {Ts: at(9, 5)}, {Ts: at(9, 10)},
		{Ts: at(10, 30)}, // 80 min pause → gap
		{Ts: at(10, 35)},
	}
	slides := Plan(shots, GapFor(5*time.Minute), cairo)
	kinds := []SlideKind{}
	for _, s := range slides {
		kinds = append(kinds, s.Kind)
	}
	want := []SlideKind{SlideTitle, SlideShots, SlideShots, SlideShots, SlideGap, SlideShots, SlideShots}
	if len(kinds) != len(want) {
		t.Fatalf("kinds = %v, want %v", kinds, want)
	}
	for i := range want {
		if kinds[i] != want[i] {
			t.Fatalf("kinds = %v, want %v", kinds, want)
		}
	}
	gap := slides[4]
	if gap.At.Format("15:04") != "09:10" || gap.Until.Format("15:04") != "10:30" {
		t.Fatalf("gap = %s–%s", gap.At.Format("15:04"), gap.Until.Format("15:04"))
	}
}

func TestPlanPutsDisplaysOfOneCaptureSideBySide(t *testing.T) {
	shots := []Shot{
		{Ts: at(9, 0), DisplayID: ip(0)},
		{Ts: at(9, 0) + 2, DisplayID: ip(1)},
		{Ts: at(9, 5), DisplayID: ip(0)},
	}
	slides := Plan(shots, GapFor(5*time.Minute), cairo)
	if len(slides) != 3 || len(slides[1].Shots) != 2 || len(slides[2].Shots) != 1 {
		t.Fatalf("got %d slides; first has %d shots", len(slides), len(slides[1].Shots))
	}
}

func TestPlanDoesNotMergeTheSameDisplayTwice(t *testing.T) {
	shots := []Shot{{Ts: at(9, 0), DisplayID: ip(0)}, {Ts: at(9, 0) + 5, DisplayID: ip(0)}}
	if got := len(Plan(shots, time.Hour, cairo)); got != 3 {
		t.Fatalf("slides = %d, want title + 2", got)
	}
}

func TestGapForNeverBelowTwentyMinutes(t *testing.T) {
	if GapFor(time.Minute) != 20*time.Minute {
		t.Fatal("short interval must still allow a 20 minute pause")
	}
	if GapFor(10*time.Minute) != 30*time.Minute {
		t.Fatal("gap is three missed captures")
	}
}

func TestTypicalIntervalIgnoresMultiDisplayPairs(t *testing.T) {
	shots := []Shot{{Ts: at(9, 0)}, {Ts: at(9, 0) + 1}, {Ts: at(9, 5)}, {Ts: at(9, 10)}, {Ts: at(11, 0)}}
	if got := typicalInterval(shots); got != 5*time.Minute {
		t.Fatalf("interval = %s", got)
	}
}

func TestLatinFallsBackForArabicNames(t *testing.T) {
	if Latin("أحمد", "ahmed@x.com") != "ahmed@x.com" {
		t.Fatal("Arabic name must fall back")
	}
	if Latin("José Núñez", "x") != "José Núñez" {
		t.Fatal("accented Latin is drawable")
	}
}

func TestFitKeepsAspectRatio(t *testing.T) {
	r := fit(image.Rect(0, 0, 1920, 1200), image.Rect(0, 0, Width, Height))
	if r.Dy() != Height || r.Dx() != 1152 || r.Min.X != 64 {
		t.Fatalf("fit = %v", r)
	}
}

func writePNG(t *testing.T, dir, name string, c color.RGBA) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 1600, 900))
	for i := 0; i < len(img.Pix); i += 4 {
		img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = c.R, c.G, c.B, 255
	}
	p := filepath.Join(dir, name)
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := png.Encode(f, img); err != nil {
		t.Fatal(err)
	}
	return p
}

func testRenderer(t *testing.T) *renderer {
	t.Helper()
	day := time.Date(2026, 12, 6, 0, 0, 0, 0, cairo)
	r, err := newRenderer(Card{Name: "Test User", Day: day, Shots: 2,
		First: day.Add(9 * time.Hour), Last: day.Add(17 * time.Hour),
		DayLen: [2]time.Time{day.Add(9 * time.Hour), day.Add(17 * time.Hour)}})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestRenderDrawsScreenshotAndMissingFile(t *testing.T) {
	dir := t.TempDir()
	red := writePNG(t, dir, "a.png", color.RGBA{200, 30, 30, 255})
	r := testRenderer(t)

	img := r.Render(Slide{Kind: SlideShots, Shots: []Shot{{Path: red}}, At: time.Unix(at(12, 0), 0).In(cairo)})
	if img.Bounds().Dx() != Width || img.Bounds().Dy() != Height {
		t.Fatalf("size = %v", img.Bounds())
	}
	if c := img.RGBAAt(Width/2, Height/2); c.R < 150 || c.G > 80 {
		t.Fatalf("centre pixel %v is not the screenshot", c)
	}
	// Progress bar: noon is half-way through 09:00–17:00 (3/8).
	if c := img.RGBAAt(int(0.30*Width), Height-2); c != colAccent {
		t.Fatalf("progress bar pixel = %v", c)
	}

	missing := r.Render(Slide{Kind: SlideShots, Shots: []Shot{{Path: filepath.Join(dir, "nope.webp")}}, At: time.Unix(at(12, 0), 0)})
	if missing == nil {
		t.Fatal("a missing screenshot must render a placeholder, not fail")
	}
}

type countWriter struct{ n int64 }

func (w *countWriter) Write(p []byte) (int, error) { w.n += int64(len(p)); return len(p), nil }

func TestWriteFramesMatchesTiming(t *testing.T) {
	dir := t.TempDir()
	a := writePNG(t, dir, "a.png", color.RGBA{255, 0, 0, 255})
	b := writePNG(t, dir, "b.png", color.RGBA{0, 0, 255, 255})
	slides := Plan([]Shot{{Ts: at(9, 0), Path: a}, {Ts: at(9, 5), Path: b}}, time.Hour, cairo)
	w := &countWriter{}
	n, err := writeFrames(w, slides, testRenderer(t), DefaultTiming)
	if err != nil {
		t.Fatal(err)
	}
	if want := DefaultTiming.TotalFrames(slides); n != want {
		t.Fatalf("frames = %d, want %d", n, want)
	}
	if w.n != int64(n)*Width*Height*4 {
		t.Fatalf("bytes = %d for %d frames", w.n, n)
	}
}

func TestBlendIsSmoothAndEnded(t *testing.T) {
	a, b, dst := image.NewRGBA(image.Rect(0, 0, 1, 1)), image.NewRGBA(image.Rect(0, 0, 1, 1)), image.NewRGBA(image.Rect(0, 0, 1, 1))
	a.Pix[0], b.Pix[0] = 0, 200
	blend(dst, a, b, ease(0.5))
	if dst.Pix[0] < 95 || dst.Pix[0] > 105 {
		t.Fatalf("mid-fade = %d", dst.Pix[0])
	}
	if ease(0) != 0 || ease(1) != 1 {
		t.Fatal("ease must start at 0 and end at 1")
	}
}

func TestKeyRejectsNonUUIDAndBadDay(t *testing.T) {
	good := "1f0b8270-8353-448b-82d2-cbab8e56d2f4"
	if _, err := Key("../x", good, "2026-12-06"); err == nil {
		t.Fatal("non-uuid business accepted")
	}
	if _, err := Key(good, good, "2026-12-06/../../x"); err == nil {
		t.Fatal("bad day accepted")
	}
	k, err := Key(good, good, "2026-12-06")
	if err != nil || k != filepath.Join("timelapses", good, good, "2026-12-06.mp4") {
		t.Fatalf("key = %q, %v", k, err)
	}
}

func TestLocalStoreConfinesKeys(t *testing.T) {
	s := LocalStore{Root: t.TempDir()}
	if _, err := s.Open("../../etc/passwd"); err == nil {
		t.Fatal("escaped root")
	}
}

// TestEncodeProducesPlayableMP4 runs only where ffmpeg is installed (the
// production image installs it; CI and laptops may not).
func TestEncodeProducesPlayableMP4(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed")
	}
	dir := t.TempDir()
	shots := []Shot{
		{Ts: at(9, 0), Path: writePNG(t, dir, "a.png", color.RGBA{255, 0, 0, 255})},
		{Ts: at(9, 5), Path: writePNG(t, dir, "b.png", color.RGBA{0, 255, 0, 255})},
		{Ts: at(11, 0), Path: writePNG(t, dir, "c.png", color.RGBA{0, 0, 255, 255})},
	}
	slides := Plan(shots, GapFor(5*time.Minute), cairo)
	out := filepath.Join(dir, "day.mp4")
	length, err := DefaultEncoder.Encode(context.Background(), slides, testRenderer(t), DefaultTiming, out)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(out)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	head := make([]byte, 12)
	if _, err := io.ReadFull(f, head); err != nil || string(head[4:8]) != "ftyp" {
		t.Fatalf("not an MP4: %q %v", head, err)
	}
	if length < 4*time.Second {
		t.Fatalf("length = %s", length)
	}
}

func TestDefaultTimingIsOneAndAHalfSecondsPerShot(t *testing.T) {
	if DefaultTiming.FPS != 30 || DefaultTiming.Hold != 1200*time.Millisecond ||
		DefaultTiming.Fade != 300*time.Millisecond || DefaultTiming.Title != 1500*time.Millisecond {
		t.Fatalf("DefaultTiming = %+v", DefaultTiming)
	}
	// Title + two shots: 45 + 9 + 36 + 9 + 36 frames.
	slides := Plan([]Shot{{Ts: at(9, 0)}, {Ts: at(9, 5)}}, time.Hour, cairo)
	if got := DefaultTiming.TotalFrames(slides); got != 135 {
		t.Fatalf("frames = %d, want 135", got)
	}
}

func TestTimelineSkipsCardsAndIsSorted(t *testing.T) {
	shots := []Shot{
		{Ts: at(9, 0), DisplayID: ip(0)}, {Ts: at(9, 0) + 2, DisplayID: ip(1)}, // one slide
		{Ts: at(9, 5)},
		{Ts: at(10, 30)}, // gap card before this one
		{Ts: at(10, 35)},
	}
	slides := Plan(shots, GapFor(5*time.Minute), cairo)
	tl := DefaultTiming.Timeline(slides)
	// Frames: title 45, fade 9 → shot@54; +36+9 → shot@99; +36+9 gap 45 +9 → shot@198; +36+9 → shot@243.
	want := []TimelineEntry{
		{TMs: 1800, Ts: at(9, 0)},
		{TMs: 3300, Ts: at(9, 5)},
		{TMs: 6600, Ts: at(10, 30)},
		{TMs: 8100, Ts: at(10, 35)},
	}
	if len(tl) != len(want) {
		t.Fatalf("timeline = %+v, want %+v", tl, want)
	}
	for i := range want {
		if tl[i] != want[i] {
			t.Fatalf("timeline[%d] = %+v, want %+v (all: %+v)", i, tl[i], want[i], tl)
		}
		if i > 0 && (tl[i].TMs <= tl[i-1].TMs || tl[i].Ts < tl[i-1].Ts) {
			t.Fatalf("timeline not sorted: %+v", tl)
		}
	}
	if len(DefaultTiming.Timeline(nil)) != 0 {
		t.Fatal("no slides must give an empty timeline")
	}
}

func TestTimelineRoundsUpToTheFrame(t *testing.T) {
	// Frame 1 at 30 fps starts at 33.33 ms: 34 ms is inside it, 33 ms is not.
	if got := DefaultTiming.frameMS(1); got != 34 {
		t.Fatalf("frameMS(1) = %d, want 34", got)
	}
	if got := DefaultTiming.frameMS(30); got != 1000 {
		t.Fatalf("frameMS(30) = %d, want 1000", got)
	}
}

// pixelWriter records the centre pixel of every frame writeFrames emits.
type pixelWriter struct{ px [][4]byte }

func (w *pixelWriter) Write(p []byte) (int, error) {
	o := ((Height/2)*Width + Width/2) * 4
	w.px = append(w.px, [4]byte{p[o], p[o+1], p[o+2], p[o+3]})
	return len(p), nil
}

// The timeline must point at the exact frame where the encoder first shows
// each screenshot fully, so the dashboard's clock and hour seek line up.
func TestTimelineMatchesEncodedFrames(t *testing.T) {
	dir := t.TempDir()
	red := writePNG(t, dir, "a.png", color.RGBA{255, 0, 0, 255})
	blue := writePNG(t, dir, "b.png", color.RGBA{0, 0, 255, 255})
	green := writePNG(t, dir, "c.png", color.RGBA{0, 255, 0, 255})
	slides := Plan([]Shot{{Ts: at(9, 0), Path: red}, {Ts: at(9, 5), Path: blue}, {Ts: at(11, 0), Path: green}},
		GapFor(5*time.Minute), cairo)
	w := &pixelWriter{}
	if _, err := writeFrames(w, slides, testRenderer(t), DefaultTiming); err != nil {
		t.Fatal(err)
	}
	tl := DefaultTiming.Timeline(slides)
	colors := [][4]byte{{255, 0, 0, 255}, {0, 0, 255, 255}, {0, 255, 0, 255}}
	if len(tl) != len(colors) {
		t.Fatalf("timeline = %+v", tl)
	}
	for i, e := range tl {
		frame := int(e.TMs * int64(DefaultTiming.FPS) / 1000) // the frame on screen at TMs
		if frame >= len(w.px) {
			t.Fatalf("entry %d points past the end (frame %d of %d)", i, frame, len(w.px))
		}
		if w.px[frame] != colors[i] {
			t.Fatalf("entry %d: frame %d shows %v, want %v", i, frame, w.px[frame], colors[i])
		}
		if w.px[frame-1] == colors[i] {
			t.Fatalf("entry %d: frame %d already shows the slide fully; timeline is late", i, frame-1)
		}
	}
}
