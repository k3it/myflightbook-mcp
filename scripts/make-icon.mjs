// Draws assets/icon.png (512x512): an original mark, a logbook page with ruled lines and a tick.
import { writeFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";

const N = 512;
const px = Buffer.alloc((N * 4 + 1) * N);
const seg = (x, y, [ax, ay, bx, by]) => {
  const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
  return Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay));
};
const box = (x, y, x0, y0, x1, y1, r) =>
  Math.hypot(Math.max(x0 + r - x, x - x1 + r, 0), Math.max(y0 + r - y, y - y1 + r, 0)) - r;
const lines = [[176, 176, 336, 176], [176, 232, 336, 232], [176, 288, 256, 288]];
const tick = [[272, 344, 312, 384], [312, 384, 396, 284]];
const clamp = (v) => Math.max(0, Math.min(1, v));
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    // rounded square with a vertical blue gradient, transparent outside
    const r = 112;
    const dx = Math.max(Math.abs(x - 255.5) - (240 - r), 0);
    const dy = Math.max(Math.abs(y - 255.5) - (240 - r), 0);
    const alpha = clamp(r - Math.hypot(dx, dy) + 0.5);
    let c = [16 + (y / N) * 6, 110 + (1 - y / N) * 40, 104 + (1 - y / N) * 40];
    const mix = (to, a) => (c = c.map((v, k) => Math.round(v + (to[k] - v) * a)));
    mix([255, 255, 255], clamp(0.5 - box(x, y, 128, 104, 384, 408, 28)));
    for (const l of lines) mix([150, 176, 180], clamp(9 - seg(x, y, l)));
    for (const l of tick) mix([255, 255, 255], clamp(34 - seg(x, y, l)));
    for (const l of tick) mix([240, 140, 30], clamp(20 - seg(x, y, l)));
    px.set([...c, Math.round(alpha * 255)], y * (N * 4 + 1) + 1 + x * 4);
  }
}
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};
const head = Buffer.alloc(13);
head.writeUInt32BE(N, 0);
head.writeUInt32BE(N, 4);
head.set([8, 6, 0, 0, 0], 8);
writeFileSync(new URL("../assets/icon.png", import.meta.url), Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(px)), chunk("IEND", Buffer.alloc(0)),
]));
