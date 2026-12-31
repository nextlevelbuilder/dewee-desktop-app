//! Turning the BGRA rows GDI hands over into the encoded image a capture returns: cropping,
//! composing, scaling down and encoding. Nothing here calls the OS.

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

impl Rgb {
    /// A black image.
    pub fn black(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            data: vec![0; width as usize * height as usize * 3],
        }
    }

    /// From top-down 32-bit BGRX rows with no padding, as a 32-bit DIB section holds them.
    /// `None` when the data does not hold exactly `width` by `height` pixels.
    pub fn from_bgrx(width: u32, height: u32, data: &[u8]) -> Option<Self> {
        let pixels = (width as usize).checked_mul(height as usize)?;
        if pixels.checked_mul(4)? != data.len() {
            return None;
        }
        let mut out = Vec::with_capacity(pixels * 3);
        for p in data.chunks_exact(4) {
            out.extend_from_slice(&[p[2], p[1], p[0]]);
        }
        Some(Self {
            width,
            height,
            data: out,
        })
    }

    /// The part `(x, y, width, height)` of this image, black where it lies outside.
    pub fn crop(&self, x: i64, y: i64, width: u32, height: u32) -> Self {
        let mut out = Self::black(width, height);
        let x0 = x.clamp(0, i64::from(self.width));
        let y0 = y.clamp(0, i64::from(self.height));
        let x1 = x
            .saturating_add(i64::from(width))
            .clamp(0, i64::from(self.width));
        let y1 = y
            .saturating_add(i64::from(height))
            .clamp(0, i64::from(self.height));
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

    /// Makes the part `(x, y, width, height)` black, as far as it lies inside the image.
    pub fn blank(&mut self, x: i64, y: i64, width: u32, height: u32) {
        let inside = |from: i64, length: u32, most: u32| {
            let most = i64::from(most);
            let end = from.saturating_add(i64::from(length)).clamp(0, most);
            (from.clamp(0, most) as usize, end as usize)
        };
        let (x0, x1) = inside(x, width, self.width);
        let (y0, y1) = inside(y, height, self.height);
        for row in y0..y1 {
            let start = row * self.width as usize * 3;
            self.data[start + x0 * 3..start + x1 * 3].fill(0);
        }
    }

    /// Every pixel is the same, as a window that drew nothing is.
    pub fn is_uniform(&self) -> bool {
        let mut pixels = self.data.chunks_exact(3);
        let first = pixels.next();
        pixels.all(|p| Some(p) == first)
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

    /// Encodes the image as PNG, or JPEG at `quality` (1 to 100). Encoding has no effect
    /// on the desktop, so a failure is never an unknown outcome.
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

    #[test]
    fn a_blanked_part_stays_inside_the_picture_and_a_plain_picture_is_uniform() {
        let mut image = Rgb {
            width: 3,
            height: 2,
            data: vec![9; 18],
        };
        assert!(image.is_uniform());
        image.blank(2, -5, 40, 6);
        assert_eq!(
            image.data,
            [9, 9, 9, 9, 9, 9, 0, 0, 0, 9, 9, 9, 9, 9, 9, 9, 9, 9]
        );
        assert!(!image.is_uniform());
        image.blank(-1, -1, 9, 9);
        assert_eq!(image.data, vec![0; 18]);
    }

    #[test]
    fn bgrx_rows_become_rgb_and_wrong_lengths_are_refused() {
        let img = Rgb::from_bgrx(2, 1, &[1, 2, 3, 0, 4, 5, 6, 255]).unwrap();
        assert_eq!(img.data, [3, 2, 1, 6, 5, 4]);
        assert_eq!(Rgb::from_bgrx(2, 1, &[0; 7]), None);
        assert_eq!(Rgb::from_bgrx(u32::MAX, u32::MAX, &[]), None);
    }

    #[test]
    fn cropping_leaves_the_outside_black() {
        let img = Rgb {
            width: 2,
            height: 1,
            data: vec![1, 2, 3, 4, 5, 6],
        };
        assert_eq!(img.crop(1, 0, 2, 1).data, [4, 5, 6, 0, 0, 0]);
        assert_eq!(img.crop(-1, 0, 2, 1).data, [0, 0, 0, 1, 2, 3]);
        assert_eq!(img.crop(i64::MAX, 0, 1, 1).data, [0, 0, 0]);
    }

    #[test]
    fn scaling_down_averages_and_both_formats_encode() {
        let img = Rgb {
            width: 2,
            height: 1,
            data: vec![0, 0, 0, 100, 100, 100],
        };
        assert_eq!(img.scaled(1, 1).data, [50, 50, 50]);
        assert_eq!(&img.encode(ImageFormat::Png, 100).unwrap()[..4], b"\x89PNG");
        assert_eq!(
            &img.encode(ImageFormat::Jpeg, 80).unwrap()[..2],
            [0xff, 0xd8]
        );
    }
}
