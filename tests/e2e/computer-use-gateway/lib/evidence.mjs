// Checks on what the run produces: that a capture shows something, and that no key or token of
// the run is left in the files kept as evidence.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

/** Deletes each file of `dir` that holds one of `secrets`, and returns their names. */
export function removeSecrets(dir, secrets) {
  const found = [];
  for (const file of readdirSync(dir)) {
    const path = join(dir, file);
    const text = readFileSync(path).toString("latin1");
    if (!secrets.some((secret) => secret && text.includes(secret))) continue;
    rmSync(path);
    found.push(file);
  }
  return found;
}

/** How many colours an 8-bit RGB or RGBA PNG shows, counted up to 16. */
export function colours(png) {
  return palette(png, 16).size;
}

/** The colours it shows, as 0xRRGGBB, reading no further row once it has `most`. */
export function palette(png, most) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const [depth, type, , , interlace] = png.subarray(24, 29);
  const bytes = { 2: 3, 6: 4 }[type];
  if (depth !== 8 || !bytes || interlace) throw new Error(`unexpected PNG: depth ${depth}, colour type ${type}`);
  const data = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const rows = inflateSync(Buffer.concat(data));
  const stride = width * bytes;
  let above = Buffer.alloc(stride);
  const seen = new Set();
  for (let y = 0; y < height && seen.size < most; y++) {
    const filter = rows[y * (stride + 1)];
    const row = Buffer.from(rows.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const left = i < bytes ? 0 : row[i - bytes];
      const up = above[i];
      const corner = i < bytes ? 0 : above[i - bytes];
      const near = left + up - corner;
      const [a, b, c] = [Math.abs(near - left), Math.abs(near - up), Math.abs(near - corner)];
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      row[i] += [0, left, up, (left + up) >> 1, paeth][filter];
    }
    for (let i = 0; i < stride; i += bytes) seen.add(row.readUIntBE(i, 3));
    above = row;
  }
  return seen;
}
