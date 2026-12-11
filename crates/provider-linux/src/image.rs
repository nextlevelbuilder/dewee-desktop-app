//! Turning the pixels an X server or a PipeWire stream hands over into the encoded image a
//! capture returns: unpacking, blanking what must not be shown, scaling down and encoding.
//! Nothing here calls the OS, so it is tested on every OS.

use dewee_desktop_control::{ImageFormat, ProviderError};

/// An 8-bit RGB image, rows top to bottom with no padding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rgb {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// `width * height * 3` bytes.
    pub data: Vec<u8>,
}

/// How a packed 32-bit pixel holds its colours.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelLayout {
    /// The mask of each channel.
    pub red: u32,
    /// Green.
    pub green: u32,
    /// Blue.
    pub blue: u32,
    /// True when the pixel's least significant byte comes first.
    pub little_endian: bool,
}

/// The 8-bit value of `pixel`'s channel under `mask`.
fn channel(pixel: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let max = mask >> shift;
    let v = (pixel & mask) >> shift;
    ((u64::from(v) * 255 + u64::from(max) / 2) / u64::from(max)) as u8
}

impl Rgb {
    /// A black image.
    pub fn black(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            data: vec![0; width as usize * height as usize * 3],
        }
    }

    /// Unpacks `height` rows of 32-bit pixels, each row `stride` bytes long, into this image
    /// at row `top`. `None` when the data is too short or the rows do not fit.
    pub fn put_packed(
        &mut self,
        top: u32,
        rows: u32,
        stride: usize,
        data: &[u8],
        layout: PixelLayout,
    ) -> Option<()> {
        let w = self.width as usize;
        if top.checked_add(rows)? > self.height
            || stride < w * 4
            || data.len() < stride * rows as usize
        {
            return None;
        }
        for r in 0..rows as usize {
            let src = &data[r * stride..r * stride + w * 4];
            let dst_start = (top as usize + r) * w * 3;
            let dst = &mut self.data[dst_start..dst_start + w * 3];
            for (px, out) in src.chunks_exact(4).zip(dst.chunks_exact_mut(3)) {
                let bytes = [px[0], px[1], px[2], px[3]];
                let p = if layout.little_endian {
                    u32::from_le_bytes(bytes)
                } else {
                    u32::from_be_bytes(bytes)
                };
                out[0] = channel(p, layout.red);
                out[1] = channel(p, layout.green);
                out[2] = channel(p, layout.blue);
            }
        }
        Some(())
    }

    /// The part `(x, y, width, height)` of this image, black where it lies outside.
    pub fn crop(&self, x: i64, y: i64, width: u32, height: u32) -> Self {
        let mut out = Self::black(width, height);
        let x0 = x.clamp(0, i64::from(self.width));
        let y0 = y.clamp(0, i64::from(self.height));
        let x1 = (x + i64::from(width)).clamp(0, i64::from(self.width));
        let y1 = (y + i64::from(height)).clamp(0, i64::from(self.height));
        if x1 <= x0 || y1 <= y0 {
            return out;
        }
        let (sw, ow) = (self.width as usize, width as usize);
        let n = (x1 - x0) as usize * 3;
        for row in y0..y1 {
            let src = (row as usize * sw + x0 as usize) * 3;
            let dst = ((row - y) as usize * ow + (x0 - x) as usize) * 3;
            out.data[dst..dst + n].copy_from_slice(&self.data[src..src + n]);
        }
        out
    }

    /// Copies `other` into this image with its top-left corner at `(x, y)`, clipped.
    pub fn paste(&mut self, other: &Rgb, x: u32, y: u32) {
        let w = self.width.saturating_sub(x).min(other.width) as usize;
        let rows = self.height.saturating_sub(y).min(other.height) as usize;
        for r in 0..rows {
            let src = r * other.width as usize * 3;
            let dst = ((y as usize + r) * self.width as usize + x as usize) * 3;
            self.data[dst..dst + w * 3].copy_from_slice(&other.data[src..src + w * 3]);
        }
    }

    /// Paints the part of `(x, y, width, height)` inside the image black.
    pub fn blank(&mut self, x: i64, y: i64, width: u32, height: u32) {
        let x0 = x.clamp(0, i64::from(self.width)) as usize;
        let y0 = y.clamp(0, i64::from(self.height)) as usize;
        let x1 = (x + i64::from(width)).clamp(0, i64::from(self.width)) as usize;
        let y1 = (y + i64::from(height)).clamp(0, i64::from(self.height)) as usize;
        let w = self.width as usize;
        for row in y0..y1 {
            self.data[(row * w + x0) * 3..(row * w + x1) * 3].fill(0);
        }
    }

    /// The image scaled to `width` by `height`, each pixel the average of the pixels it
    /// covers (the nearest one when enlarging).
    pub fn scaled(&self, width: u32, height: u32) -> Self {
        if (width, height) == (self.width, self.height) {
            return self.clone();
        }
        let mut out = Self::black(width, height);
        if self.width == 0 || self.height == 0 {
            return out;
        }
        let span = |d: u32, dst: u32, src: u32| {
            let a = (u64::from(d) * u64::from(src) / u64::from(dst)) as usize;
            let b = (u64::from(d + 1) * u64::from(src) / u64::from(dst)) as usize;
            (a, b.max(a + 1).min(src as usize))
        };
        let sw = self.width as usize;
        for dy in 0..height {
            let (y0, y1) = span(dy, height, self.height);
            for dx in 0..width {
                let (x0, x1) = span(dx, width, self.width);
                let mut sum = [0u64; 3];
                for y in y0..y1 {
                    for x in x0..x1 {
                        let i = (y * sw + x) * 3;
                        for (s, v) in sum.iter_mut().zip(&self.data[i..i + 3]) {
                            *s += u64::from(*v);
                        }
                    }
                }
                let n = ((y1 - y0) * (x1 - x0)) as u64;
                let o = (dy as usize * width as usize + dx as usize) * 3;
                for (c, s) in sum.iter().enumerate() {
                    out.data[o + c] = ((s + n / 2) / n) as u8;
                }
            }
        }
        out
    }

    /// Encodes the image as PNG, or JPEG at `quality` (1 to 100).
    pub fn encode(&self, format: ImageFormat, quality: u8) -> Result<Vec<u8>, ProviderError> {
        let mut out = Vec::new();
        match format {
            ImageFormat::Png => {
                let mut enc = png::Encoder::new(&mut out, self.width, self.height);
                enc.set_color(png::ColorType::Rgb);
                enc.set_depth(png::BitDepth::Eight);
                let mut writer = enc.write_header().map_err(|_| ProviderError::TargetGone)?;
                writer
                    .write_image_data(&self.data)
                    .map_err(|_| ProviderError::TargetGone)?;
                writer.finish().map_err(|_| ProviderError::TargetGone)?;
            }
            ImageFormat::Jpeg => {
                let (Ok(w), Ok(h)) = (u16::try_from(self.width), u16::try_from(self.height)) else {
                    return Err(ProviderError::CaptureTooLarge);
                };
                jpeg_encoder::Encoder::new(&mut out, quality.clamp(1, 100))
                    .encode(&self.data, w, h, jpeg_encoder::ColorType::Rgb)
                    .map_err(|_| ProviderError::TargetGone)?;
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BGRX: PixelLayout = PixelLayout {
        red: 0x00ff_0000,
        green: 0x0000_ff00,
        blue: 0x0000_00ff,
        little_endian: true,
    };

    #[test]
    fn packed_pixels_unpack_by_their_masks_and_byte_order() {
        let mut img = Rgb::black(2, 1);
        // Padded rows: 12 bytes for 2 pixels.
        let data = [0x30, 0x20, 0x10, 0xff, 0x03, 0x02, 0x01, 0x00, 9, 9, 9, 9];
        img.put_packed(0, 1, 12, &data, BGRX).unwrap();
        assert_eq!(img.data, [0x10, 0x20, 0x30, 0x01, 0x02, 0x03]);
        let rgb565 = PixelLayout {
            red: 0xf800,
            green: 0x07e0,
            blue: 0x001f,
            little_endian: false,
        };
        let mut img = Rgb::black(1, 1);
        img.put_packed(0, 1, 4, &[0, 0, 0xf8, 0x1f], rgb565)
            .unwrap();
        assert_eq!(img.data, [255, 0, 255]);
        // Short data, a short stride or rows past the end are refused.
        assert_eq!(img.put_packed(0, 1, 4, &[0, 0, 0], BGRX), None);
        assert_eq!(img.put_packed(0, 1, 3, &[0; 4], BGRX), None);
        assert_eq!(img.put_packed(1, 1, 4, &[0; 4], BGRX), None);
    }

    #[test]
    fn blanking_paints_only_the_part_inside_the_image() {
        let mut img = Rgb {
            width: 3,
            height: 2,
            data: vec![7; 18],
        };
        img.blank(-5, 1, 7, 9);
        assert_eq!(&img.data[..9], &[7; 9]);
        assert_eq!(&img.data[9..15], &[0; 6]);
        assert_eq!(&img.data[15..], &[7; 3]);
    }

    #[test]
    fn cropping_copies_the_part_and_leaves_the_outside_black() {
        let mut img = Rgb::black(3, 2);
        for (i, v) in img.data.iter_mut().enumerate() {
            *v = i as u8 + 1;
        }
        let inside = img.crop(1, 0, 2, 2);
        assert_eq!(inside.data, [4, 5, 6, 7, 8, 9, 13, 14, 15, 16, 17, 18]);
        // One pixel off the top-left corner: the first row and column are outside.
        let corner = img.crop(-1, -1, 2, 2);
        assert_eq!(corner.data, [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
        assert_eq!(img.crop(5, 5, 2, 1).data, [0; 6]);
    }

    #[test]
    fn pasting_copies_into_place_and_clips_at_the_edges() {
        let mut img = Rgb::black(3, 2);
        let dot = Rgb {
            width: 2,
            height: 2,
            data: vec![9; 12],
        };
        img.paste(&dot, 2, 1);
        assert_eq!(
            img.data,
            [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9, 9, 9]
        );
        img.paste(&dot, 5, 5);
        assert_eq!(img.data.iter().filter(|b| **b == 9).count(), 3);
    }

    #[test]
    fn scaling_down_averages_the_pixels_each_one_covers() {
        let img = Rgb {
            width: 2,
            height: 2,
            data: vec![0, 0, 0, 100, 100, 100, 200, 200, 200, 100, 100, 100],
        };
        assert_eq!(img.scaled(1, 1).data, [100, 100, 100]);
        assert_eq!(img.scaled(2, 1).data, [100, 100, 100, 100, 100, 100]);
        assert_eq!(img.scaled(4, 4).data.len(), 48);
        assert_eq!(img.scaled(2, 2), img);
    }

    #[test]
    fn images_encode_as_png_and_jpeg() {
        let img = Rgb {
            width: 3,
            height: 2,
            data: (0..18).collect(),
        };
        let png = img.encode(ImageFormat::Png, 100).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let jpeg = img.encode(ImageFormat::Jpeg, 80).unwrap();
        assert_eq!(&jpeg[..2], &[0xff, 0xd8]);
        let wide = Rgb::black(70_000, 1);
        assert_eq!(
            wide.encode(ImageFormat::Jpeg, 80),
            Err(ProviderError::CaptureTooLarge)
        );
    }
}
