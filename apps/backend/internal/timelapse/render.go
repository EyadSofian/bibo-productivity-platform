package timelapse

import (
	"fmt"
	"image"
	"image/color"
	_ "image/jpeg" // older agents and tests may store JPEG or PNG
	_ "image/png"
	"os"
	"sync"
	"time"
	"unicode"

	"golang.org/x/image/draw"
	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
	_ "golang.org/x/image/webp" // the desktop agent uploads WebP
)

// Output size. 720p keeps text in a screenshot readable while a full day stays
// a few megabytes.
const (
	Width  = 1280
	Height = 720
)

var (
	colBackground = color.RGBA{0x0f, 0x11, 0x15, 0xff}
	colPanel      = color.RGBA{0x00, 0x00, 0x00, 0xb4}
	colText       = color.RGBA{0xf5, 0xf6, 0xf8, 0xff}
	colMuted      = color.RGBA{0xa3, 0xa9, 0xb5, 0xff}
	colAccent     = color.RGBA{0x3d, 0x8b, 0xfd, 0xff}
	colTrack      = color.RGBA{0xff, 0xff, 0xff, 0x30}
)

type faces struct {
	big, label, small font.Face
}

var (
	facesOnce sync.Once
	facesVal  faces
	facesErr  error
)

func loadFaces() (faces, error) {
	facesOnce.Do(func() {
		bold, err := opentype.Parse(gobold.TTF)
		if err != nil {
			facesErr = err
			return
		}
		reg, err := opentype.Parse(goregular.TTF)
		if err != nil {
			facesErr = err
			return
		}
		mk := func(f *opentype.Font, size float64) font.Face {
			face, e := opentype.NewFace(f, &opentype.FaceOptions{Size: size, DPI: 72, Hinting: font.HintingFull})
			if e != nil && facesErr == nil {
				facesErr = e
			}
			return face
		}
		facesVal = faces{big: mk(bold, 44), label: mk(bold, 26), small: mk(reg, 20)}
	})
	return facesVal, facesErr
}

// Card is the text printed on title and gap slides.
type Card struct {
	Name   string
	Day    time.Time
	Shots  int
	First  time.Time
	Last   time.Time
	DayLen [2]time.Time // span the progress bar covers
}

// renderer turns slides into frames. Decoded screenshots are not cached: a
// slide is rendered once and kept only while it fades.
type renderer struct {
	f    faces
	card Card
}

func newRenderer(card Card) (*renderer, error) {
	f, err := loadFaces()
	if err != nil {
		return nil, err
	}
	return &renderer{f: f, card: card}, nil
}

func blank() *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, Width, Height))
	draw.Draw(img, img.Bounds(), &image.Uniform{colBackground}, image.Point{}, draw.Src)
	return img
}

// Render draws one slide. A screenshot that cannot be read is drawn as a
// placeholder rather than failing the whole day.
func (r *renderer) Render(s Slide) *image.RGBA {
	img := blank()
	switch s.Kind {
	case SlideTitle:
		r.title(img)
	case SlideGap:
		r.gap(img, s)
	case SlideShots:
		r.shots(img, s)
	}
	return img
}

func (r *renderer) title(img *image.RGBA) {
	c := r.card
	y := Height/2 - 50
	centered(img, r.f.big, Latin(c.Name, "Employee"), y, colText)
	centered(img, r.f.label, c.Day.Format("Monday, 2 January 2006"), y+52, colMuted)
	if c.Shots > 0 {
		line := fmt.Sprintf("%d screenshots · %s – %s", c.Shots, c.First.Format("15:04"), c.Last.Format("15:04"))
		centered(img, r.f.small, line, y+96, colMuted)
	}
}

func (r *renderer) gap(img *image.RGBA, s Slide) {
	mins := int(s.Until.Sub(s.At).Round(time.Minute) / time.Minute)
	y := Height/2 - 30
	centered(img, r.f.big, "No screenshots", y, colText)
	centered(img, r.f.label, fmt.Sprintf("%s – %s · %s", s.At.Format("15:04"), s.Until.Format("15:04"), humanMinutes(mins)), y+50, colMuted)
	centered(img, r.f.small, "Idle, locked, offline or outside the schedule", y+92, colMuted)
	r.progress(img, s.Until)
}

func (r *renderer) shots(img *image.RGBA, s Slide) {
	n := len(s.Shots)
	cellW := Width / n
	for i, shot := range s.Shots {
		cell := image.Rect(i*cellW, 0, (i+1)*cellW, Height)
		if n > 1 {
			cell = cell.Inset(4)
		}
		src, err := decodeFile(shot.Path)
		if err != nil {
			centeredIn(img, r.f.small, "Screenshot unavailable", cell, colMuted)
			continue
		}
		draw.CatmullRom.Scale(img, fit(src.Bounds(), cell), src, src.Bounds(), draw.Src, nil)
	}
	r.stamp(img, s.At, n)
	r.progress(img, s.At)
}

// stamp prints the capture time on a dark pill in the bottom-left corner.
func (r *renderer) stamp(img *image.RGBA, at time.Time, displays int) {
	clock := at.Format("15:04")
	day := at.Format("Mon 2 Jan")
	if displays > 1 {
		day += fmt.Sprintf(" · %d screens", displays)
	}
	cw := font.MeasureString(r.f.label, clock).Ceil()
	dw := font.MeasureString(r.f.small, day).Ceil()
	box := image.Rect(16, Height-70, 16+cw+dw+48, Height-22)
	draw.Draw(img, box, &image.Uniform{colPanel}, image.Point{}, draw.Over)
	text(img, r.f.label, clock, box.Min.X+16, box.Max.Y-15, colText)
	text(img, r.f.small, day, box.Min.X+16+cw+16, box.Max.Y-16, colMuted)
}

// progress draws a thin bar along the bottom edge showing how far through the
// working day this moment is.
func (r *renderer) progress(img *image.RGBA, at time.Time) {
	from, to := r.card.DayLen[0], r.card.DayLen[1]
	if !to.After(from) {
		return
	}
	frac := float64(at.Sub(from)) / float64(to.Sub(from))
	frac = min(max(frac, 0), 1)
	track := image.Rect(0, Height-5, Width, Height)
	draw.Draw(img, track, &image.Uniform{colTrack}, image.Point{}, draw.Over)
	done := image.Rect(0, Height-5, int(frac*Width), Height)
	draw.Draw(img, done, &image.Uniform{colAccent}, image.Point{}, draw.Src)
}

func decodeFile(path string) (image.Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	return img, err
}

// fit centres src inside cell, scaled to the largest size that keeps its
// aspect ratio.
func fit(src, cell image.Rectangle) image.Rectangle {
	sw, sh := src.Dx(), src.Dy()
	if sw == 0 || sh == 0 {
		return cell
	}
	cw, ch := cell.Dx(), cell.Dy()
	w, h := cw, sh*cw/sw
	if h > ch {
		w, h = sw*ch/sh, ch
	}
	x := cell.Min.X + (cw-w)/2
	y := cell.Min.Y + (ch-h)/2
	return image.Rect(x, y, x+w, y+h)
}

func text(img *image.RGBA, face font.Face, s string, x, y int, c color.Color) {
	d := &font.Drawer{Dst: img, Src: image.NewUniform(c), Face: face, Dot: fixed.P(x, y)}
	d.DrawString(s)
}

// centered draws s horizontally centred with its baseline at y.
func centered(img *image.RGBA, face font.Face, s string, y int, c color.Color) {
	w := font.MeasureString(face, s).Ceil()
	text(img, face, s, (Width-w)/2, y, c)
}

// centeredIn draws s in the middle of r.
func centeredIn(img *image.RGBA, face font.Face, s string, r image.Rectangle, c color.Color) {
	w := font.MeasureString(face, s).Ceil()
	x := r.Min.X + (r.Dx()-w)/2
	y := r.Min.Y + r.Dy()/2 + face.Metrics().Ascent.Ceil()/2
	text(img, face, s, x, y, c)
}

func humanMinutes(m int) string {
	if m < 60 {
		return fmt.Sprintf("%d min", m)
	}
	if m%60 == 0 {
		return fmt.Sprintf("%d h", m/60)
	}
	return fmt.Sprintf("%d h %d min", m/60, m%60)
}

// Latin returns s if the bundled Latin font can draw every letter of it, else
// fallback. Arabic names need a text shaper the Go font stack does not have, so
// the title card shows the login identifier instead of broken glyphs.
func Latin(s, fallback string) string {
	if s == "" {
		return fallback
	}
	for _, r := range s {
		if r > unicode.MaxLatin1 && !unicode.Is(unicode.Latin, r) {
			return fallback
		}
	}
	return s
}

// blend writes a cross-fade of a and b into dst with weight t of b (0..1).
func blend(dst, a, b *image.RGBA, t float64) {
	w := uint32(t*256 + 0.5)
	if w > 256 {
		w = 256
	}
	iw := 256 - w
	for i := range dst.Pix {
		dst.Pix[i] = uint8((uint32(a.Pix[i])*iw + uint32(b.Pix[i])*w) >> 8)
	}
}

// ease is smoothstep: the fade starts and ends gently instead of linearly.
func ease(t float64) float64 { return t * t * (3 - 2*t) }
