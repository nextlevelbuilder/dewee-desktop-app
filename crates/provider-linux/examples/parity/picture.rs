//! The pixels of a PNG capture, to tell whether a region capture shows that part of the
//! whole picture. The macOS self-test uses it too.

use std::collections::HashSet;

/// A capture's pixels, as red, green and blue.
pub struct Picture {
    pub width: u32,
    pub height: u32,
    pixels: Vec<[u8; 3]>,
}

impl Picture {
    pub fn decode(data: &[u8]) -> Result<Self, String> {
        let mut decoder = png::Decoder::new(data);
        decoder.set_transformations(png::Transformations::normalize_to_color8());
        let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
        let mut buffer = vec![0; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buffer).map_err(|e| e.to_string())?;
        let channels = info.color_type.samples();
        if channels < 3 {
            return Err(format!("not a colour picture: {:?}", info.color_type));
        }
        Ok(Self {
            width: info.width,
            height: info.height,
            pixels: buffer[..info.buffer_size()]
                .chunks_exact(channels)
                .map(|p| [p[0], p[1], p[2]])
                .collect(),
        })
    }

    /// How many pixels `is` holds for.
    pub fn count(&self, is: impl Fn([u8; 3]) -> bool) -> usize {
        self.pixels.iter().filter(|p| is(**p)).count()
    }

    /// Whether `part` is what this picture shows from `(x, y)`. A few pixels may differ, as
    /// a text caret does between two captures. A part of one colour proves nothing.
    pub fn holds(&self, part: &Self, x: u32, y: u32) -> Result<String, String> {
        if x + part.width > self.width || y + part.height > self.height {
            return Err(format!(
                "{}x{} at ({x}, {y}) is not inside {}x{}",
                part.width, part.height, self.width, self.height
            ));
        }
        let colours: HashSet<[u8; 3]> = part.pixels.iter().copied().collect();
        if colours.len() < 2 {
            return Err("the part is of one colour, so it cannot be placed".into());
        }
        let rows = part.pixels.chunks_exact(part.width as usize);
        let differing: usize = rows
            .enumerate()
            .map(|(row, pixels)| {
                let from = (y as usize + row) * self.width as usize + x as usize;
                let whole = &self.pixels[from..from + pixels.len()];
                pixels.iter().zip(whole).filter(|(a, b)| a != b).count()
            })
            .sum();
        if differing > part.pixels.len() / 200 {
            return Err(format!(
                "{differing} of {} pixels differ from that part of the whole",
                part.pixels.len()
            ));
        }
        Ok(format!(
            "{}x{} pixels of {} colours as in the whole picture, {differing} differing",
            part.width,
            part.height,
            colours.len()
        ))
    }
}
