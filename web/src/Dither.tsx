// Dot-matrix artwork. A scene is drawn small, in greys, with ordinary canvas calls; every pixel of
// that small picture then becomes one square dot, lit or not by an ordered (Bayer) threshold. Areas a
// scene paints in pure red come out in the lamp colour.
import { useEffect, useRef } from "react";

/** Draws into a `vw` by `vh` space. `t` is seconds, for scenes that move. */
export type Scene = (c: CanvasRenderingContext2D, t: number) => void;

const BAYER = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57,
  25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
];
const BONE = "#eeebe4";
const GREY = "#a6a39b";
const LAMP = "#ffb020";
const STAR = "rgba(238,235,228,0.34)";

type Props = { scene: Scene; vw: number; vh: number; pitch?: number; fps?: number; stars?: boolean; stillAt?: number; className?: string; label: string };

export function Dither({ scene, vw, vh, pitch = 4, fps = 0, stars = false, stillAt = 0, className, label }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const out = ref.current!;
    const box = out.parentElement!;
    const src = document.createElement("canvas");
    const sctx = src.getContext("2d", { willReadFrequently: true })!;
    const octx = out.getContext("2d")!;
    const still = !fps || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let cols = 0;
    let rows = 0;
    let px = 0;
    let raf = 0;
    let last = -1e9;
    let visible = true;

    const size = () => {
      const r = box.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      cols = Math.max(8, Math.floor(r.width / pitch));
      rows = Math.max(8, Math.floor(r.height / pitch));
      px = Math.round(pitch * dpr);
      out.width = cols * px;
      out.height = rows * px;
      out.style.width = `${cols * pitch}px`;
      out.style.height = `${rows * pitch}px`;
      src.width = cols;
      src.height = rows;
    };

    const draw = (t: number) => {
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.clearRect(0, 0, cols, rows);
      const k = Math.min(cols / vw, rows / vh);
      sctx.setTransform(k, 0, 0, k, (cols - vw * k) / 2, (rows - vh * k) / 2);
      scene(sctx, t);
      const data = sctx.getImageData(0, 0, cols, rows).data;
      const dot = px - Math.max(1, Math.round(px / 4));
      const lit: number[] = [];
      const mid: number[] = [];
      const lamp: number[] = [];
      const far: number[] = [];
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const i = (y * cols + x) * 4;
          const a = data[i + 3]! / 255;
          const r = data[i]! * a;
          const g = data[i + 1]! * a;
          const b = data[i + 2]! * a;
          const accent = r - Math.max(g, b) > 40;
          const lum = accent ? r / 255 : (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          if (lum > (BAYER[(y & 7) * 8 + (x & 7)]! + 0.5) / 64) (accent ? lamp : lum > 0.62 ? lit : mid).push(x, y);
          else if (stars && lum < 0.02 && ((x * 73856093) ^ (y * 19349663)) % 211 === 0) far.push(x, y);
        }
      }
      octx.clearRect(0, 0, out.width, out.height);
      for (const [cells, colour] of [
        [far, STAR],
        [mid, GREY],
        [lit, BONE],
        [lamp, LAMP],
      ] as const) {
        octx.fillStyle = colour;
        for (let n = 0; n < cells.length; n += 2) octx.fillRect(cells[n]! * px, cells[n + 1]! * px, dot, dot);
      }
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (!visible || now - last < 1000 / fps) return;
      last = now;
      draw(now / 1000);
    };

    size();
    draw(stillAt);
    const resized = new ResizeObserver(() => {
      size();
      draw(still ? stillAt : performance.now() / 1000);
    });
    resized.observe(box);
    const seen = new IntersectionObserver(([e]) => (visible = !!e?.isIntersecting));
    seen.observe(box);
    if (!still) raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      resized.disconnect();
      seen.disconnect();
    };
  }, [scene, vw, vh, pitch, fps, stars, stillAt]);

  return (
    <div className={`dither${className ? ` ${className}` : ""}`}>
      <canvas ref={ref} role="img" aria-label={label} />
    </div>
  );
}

// ------------------------------------------------------------------ scenes
const g = (v: number, a = 1) => {
  const n = Math.round(Math.max(0, Math.min(1, v)) * 255);
  return `rgba(${n},${n},${n},${a})`;
};
const red = (v: number, a = 1) => `rgba(${Math.round(Math.max(0, Math.min(1, v)) * 255)},0,0,${a})`;

/** The keeper: a lighthouse whose lamp is the one coloured thing on the page. 150 by 150. */
export const lighthouse: Scene = (c, t) => {
  const cx = 62;
  const lx = cx;
  const ly = 46.5;

  // The lamp turns. Seen side-on, the beam on one side lengthens as the other shortens.
  const swing = Math.cos(t * 0.45);
  c.globalCompositeOperation = "lighter";
  for (const side of [1, -1]) {
    const far = (1 + side * swing) / 2;
    const len = 34 + 100 * far;
    const half = len * (0.26 - 0.1 * far);
    const lift = -len * 0.12;
    const x2 = lx + side * len;
    const beam = c.createLinearGradient(lx, ly, x2, ly + lift);
    beam.addColorStop(0, g(0.95));
    beam.addColorStop(0.3, g(0.42 + 0.3 * far));
    beam.addColorStop(0.75, g(0.16 + 0.2 * far));
    beam.addColorStop(1, g(0.03));
    c.fillStyle = beam;
    c.beginPath();
    c.moveTo(lx, ly - 2);
    c.lineTo(x2, ly + lift - half);
    c.lineTo(x2, ly + lift + half);
    c.lineTo(lx, ly + 2);
    c.closePath();
    c.fill();
  }
  const halo = c.createRadialGradient(lx, ly, 0, lx, ly, 26);
  halo.addColorStop(0, red(0.7));
  halo.addColorStop(0.5, red(0.24));
  halo.addColorStop(1, red(0));
  c.fillStyle = halo;
  c.fillRect(lx - 26, ly - 26, 52, 52);
  c.globalCompositeOperation = "source-over";

  // Sea
  for (let row = 0; row < 2; row++) {
    const y = 144.5 + row * 3.5;
    const drift = Math.sin(t * 0.6 + row * 1.7) * 3;
    c.fillStyle = g(0.5 - row * 0.14);
    for (let x = -8 + row * 7; x < 156; x += 16) c.fillRect(x + drift, y, 8, 1);
  }

  // Rock
  const rock = c.createLinearGradient(20, 132, 110, 146);
  rock.addColorStop(0, g(0.95));
  rock.addColorStop(0.5, g(0.7));
  rock.addColorStop(1, g(0.34));
  c.fillStyle = rock;
  c.beginPath();
  c.moveTo(14, 143);
  c.lineTo(26, 137);
  c.lineTo(42, 133.5);
  c.lineTo(cx, 132);
  c.lineTo(86, 134);
  c.lineTo(100, 138);
  c.lineTo(112, 143);
  c.closePath();
  c.fill();
  c.fillStyle = g(0.05);
  c.beginPath();
  c.moveTo(42, 133.5);
  c.lineTo(48, 139);
  c.lineTo(40, 143);
  c.lineTo(33, 143);
  c.closePath();
  c.fill();
  c.beginPath();
  c.moveTo(86, 134);
  c.lineTo(91, 140);
  c.lineTo(84, 143);
  c.lineTo(80, 138);
  c.closePath();
  c.fill();

  // Tower, lit from the left, with two painted bands
  const tower = () => {
    c.beginPath();
    c.moveTo(cx - 19, 133);
    c.lineTo(cx - 12, 62);
    c.lineTo(cx + 12, 62);
    c.lineTo(cx + 19, 133);
    c.closePath();
  };
  const wall = c.createLinearGradient(cx - 19, 0, cx + 19, 0);
  wall.addColorStop(0, g(1));
  wall.addColorStop(0.55, g(0.96));
  wall.addColorStop(0.8, g(0.7));
  wall.addColorStop(1, g(0.5));
  c.fillStyle = wall;
  tower();
  c.fill();
  c.save();
  tower();
  c.clip();
  const band = c.createLinearGradient(cx - 19, 0, cx + 19, 0);
  band.addColorStop(0, g(0.46));
  band.addColorStop(0.6, g(0.22));
  band.addColorStop(1, g(0.06));
  c.fillStyle = band;
  c.fillRect(cx - 22, 76, 44, 15);
  c.fillRect(cx - 22, 106, 44, 15);
  c.restore();
  c.fillStyle = g(0);
  c.fillRect(cx - 3.5, 124, 7, 9);
  c.beginPath();
  c.arc(cx, 124, 3.5, Math.PI, 0);
  c.fill();
  c.fillRect(cx - 1.5, 66, 3, 5.5);
  c.fillRect(cx - 1.5, 95.5, 3, 5.5);

  // Gallery and rail
  c.fillStyle = g(0.1);
  c.fillRect(cx - 14, 62, 28, 1.8);
  c.fillStyle = g(1);
  c.fillRect(cx - 19, 57.4, 38, 4.6);
  c.fillRect(cx - 19, 51, 38, 1.1);
  for (let x = cx - 19; x <= cx + 18.5; x += 4.6) c.fillRect(x, 51, 1.1, 7);

  // Lantern room, with the lamp
  c.fillStyle = g(0.04);
  c.fillRect(cx - 10, 36, 20, 21.4);
  const glow = c.createRadialGradient(lx, ly, 0, lx, ly, 13);
  glow.addColorStop(0, red(1));
  glow.addColorStop(0.7, red(1));
  glow.addColorStop(1, red(0.55));
  c.fillStyle = glow;
  c.fillRect(cx - 9, 37, 18, 20);
  c.fillStyle = g(1);
  for (const x of [cx - 10.6, cx - 3.9, cx + 2.7, cx + 9.4]) c.fillRect(x, 36, 1.2, 21.4);
  c.fillRect(cx - 11.5, 34.6, 23, 1.6);

  // Roof
  const roof = c.createLinearGradient(cx - 13, 0, cx + 13, 0);
  roof.addColorStop(0, g(1));
  roof.addColorStop(0.5, g(0.8));
  roof.addColorStop(1, g(0.34));
  c.fillStyle = roof;
  c.beginPath();
  c.moveTo(cx - 13, 34.8);
  c.quadraticCurveTo(cx - 7, 24, cx, 21);
  c.quadraticCurveTo(cx + 7, 24, cx + 13, 34.8);
  c.closePath();
  c.fill();
  c.fillStyle = g(1);
  c.fillRect(cx - 0.6, 13.5, 1.2, 8);
  c.beginPath();
  c.arc(cx, 13.5, 1.8, 0, Math.PI * 2);
  c.fill();
};

/** A gauge whose needle is the answer to a check. 80 by 72. */
export const gauge: Scene = (c) => {
  const face = c.createRadialGradient(34, 30, 2, 40, 37, 30);
  face.addColorStop(0, g(0.4));
  face.addColorStop(1, g(0.1));
  c.fillStyle = face;
  c.beginPath();
  c.arc(40, 37, 28, 0, Math.PI * 2);
  c.fill();
  c.strokeStyle = g(1);
  c.lineWidth = 4.2;
  c.beginPath();
  c.arc(40, 37, 28, 0, Math.PI * 2);
  c.stroke();
  c.lineWidth = 1.4;
  for (let i = 0; i <= 8; i++) {
    const a = Math.PI * (0.8 + (1.4 * i) / 8);
    c.strokeStyle = g(i % 2 ? 0.6 : 0.95);
    c.beginPath();
    c.moveTo(40 + Math.cos(a) * 19.5, 37 + Math.sin(a) * 19.5);
    c.lineTo(40 + Math.cos(a) * 24, 37 + Math.sin(a) * 24);
    c.stroke();
  }
  const a = Math.PI * 1.78;
  c.strokeStyle = red(1);
  c.lineWidth = 3;
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(40 - Math.cos(a) * 5, 37 - Math.sin(a) * 5);
  c.lineTo(40 + Math.cos(a) * 20, 37 + Math.sin(a) * 20);
  c.stroke();
  c.fillStyle = g(0.95);
  c.beginPath();
  c.arc(40, 37, 3.6, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = g(0.7);
  c.fillRect(31, 50, 18, 2);
};

/** A key: one forwarder, cut for one job. 80 by 72. */
export const key: Scene = (c) => {
  c.save();
  c.translate(40, 36);
  c.rotate(-0.42);
  const metal = c.createLinearGradient(0, -14, 0, 14);
  metal.addColorStop(0, g(1));
  metal.addColorStop(1, g(0.45));
  c.strokeStyle = metal;
  c.lineWidth = 6;
  c.beginPath();
  c.arc(-20, 0, 11, 0, Math.PI * 2);
  c.stroke();
  c.fillStyle = metal;
  c.fillRect(-9, -2.6, 42, 5.2);
  c.fillRect(17, 2, 4.5, 8);
  c.fillRect(24.5, 2, 4, 5.5);
  c.fillRect(31, 2, 2.6, 9);
  c.fillStyle = red(1);
  c.beginPath();
  c.arc(-20, 0, 4.4, 0, Math.PI * 2);
  c.fill();
  c.restore();
};

/** Sent, answered, and sent again if it was not. 80 by 72. */
export const again: Scene = (c) => {
  const ring = c.createLinearGradient(14, 10, 66, 62);
  ring.addColorStop(0, g(1));
  ring.addColorStop(1, g(0.38));
  c.strokeStyle = ring;
  c.lineWidth = 5.5;
  c.beginPath();
  c.arc(40, 36, 23, -Math.PI * 0.38, Math.PI * 1.32);
  c.stroke();
  const end = -Math.PI * 0.38;
  const ex = 40 + Math.cos(end) * 23;
  const ey = 36 + Math.sin(end) * 23;
  c.fillStyle = g(1);
  c.beginPath();
  c.moveTo(ex - 9, ey - 6.5);
  c.lineTo(ex + 5.5, ey - 4);
  c.lineTo(ex - 3, ey + 8);
  c.closePath();
  c.fill();
  c.strokeStyle = g(0.3);
  c.lineWidth = 1;
  c.beginPath();
  c.arc(40, 36, 13, 0, Math.PI * 2);
  c.stroke();
  c.fillStyle = red(1);
  c.beginPath();
  c.arc(40, 36, 6, 0, Math.PI * 2);
  c.fill();
};

/** Prepaid: a short stack of coins, the top one being spent. 80 by 72. */
export const coins: Scene = (c) => {
  const coin = (y: number, top: string) => {
    const side = c.createLinearGradient(16, 0, 64, 0);
    side.addColorStop(0, g(0.75));
    side.addColorStop(0.5, g(0.4));
    side.addColorStop(1, g(0.12));
    c.fillStyle = side;
    c.beginPath();
    c.ellipse(40, y + 6, 24, 8, 0, 0, Math.PI);
    c.lineTo(16, y);
    c.lineTo(64, y);
    c.closePath();
    c.fill();
    c.fillStyle = top;
    c.beginPath();
    c.ellipse(40, y, 24, 8, 0, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = g(0.05, 0.55);
    c.lineWidth = 1;
    c.beginPath();
    c.ellipse(40, y, 17.5, 5.4, 0, 0, Math.PI * 2);
    c.stroke();
  };
  coin(54, g(0.78));
  coin(45, g(0.86));
  coin(36, g(0.95));
  coin(22, red(1));
};
