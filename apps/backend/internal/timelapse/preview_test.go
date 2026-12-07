package timelapse

import (
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestWritePreview writes sample slides as PNGs when TIMELAPSE_PREVIEW_DIR is set.
func TestWritePreview(t *testing.T) {
	out := os.Getenv("TIMELAPSE_PREVIEW_DIR")
	if out == "" {
		t.Skip("set TIMELAPSE_PREVIEW_DIR to write preview frames")
	}
	dir := t.TempDir()
	a := writePNG(t, dir, "a.png", color.RGBA{40, 90, 160, 255})
	b := writePNG(t, dir, "b.png", color.RGBA{230, 230, 230, 255})
	r := testRenderer(t)
	slides := []Slide{
		{Kind: SlideTitle},
		{Kind: SlideShots, Shots: []Shot{{Path: a}}, At: time.Unix(at(11, 35), 0).In(cairo)},
		{Kind: SlideShots, Shots: []Shot{{Path: a}, {Path: b}}, At: time.Unix(at(14, 5), 0).In(cairo)},
		{Kind: SlideGap, At: time.Unix(at(12, 10), 0).In(cairo), Until: time.Unix(at(13, 5), 0).In(cairo)},
	}
	for i, s := range slides {
		f, _ := os.Create(filepath.Join(out, []string{"title", "shot", "two-screens", "gap"}[i]+".png"))
		_ = png.Encode(f, r.Render(s))
		f.Close()
	}
}
