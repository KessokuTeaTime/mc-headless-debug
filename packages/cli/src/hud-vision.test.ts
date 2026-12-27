import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { detectHud } from './hud-vision.js';

type Orientation = 'horizontal' | 'vertical';

function fixture(width: number, height: number, seed = 1): PNG {
  const image = new PNG({ width, height });
  let state = seed >>> 0;
  for (let index = 0; index < image.data.length; index += 4) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const level = 22 + (state >>> 27);
    image.data[index] = level;
    image.data[index + 1] = level + 8;
    image.data[index + 2] = level + 3;
    image.data[index + 3] = 255;
  }
  return image;
}

function put(image: PNG, x: number, y: number, red: number, green: number, blue: number): void {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const index = (y * image.width + x) * 4;
  image.data[index] = red;
  image.data[index + 1] = green;
  image.data[index + 2] = blue;
  image.data[index + 3] = 255;
}

function drawHotbar(image: PNG, left: number, top: number, scale: number, orientation: Orientation): void {
  for (let v = 0; v < 22; v++) {
    for (let u = 0; u < 182; u++) {
      let level = 24;
      if (v === 1 || v === 19) level = 150;
      else if (v === 2 || v === 20) level = 98;
      else if (v === 0 || v === 21) level = 5;
      if (v >= 3 && v <= 18 && u > 0 && (u + 1) % 20 <= 3) {
        level = (u + 1) % 20 === 0 || (u + 1) % 20 === 2 ? 132 : 94;
      }
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const sourceX = u * scale + sx;
          const sourceY = v * scale + sy;
          const x = orientation === 'horizontal' ? left + sourceX : left + 22 * scale - 1 - sourceY;
          const y = orientation === 'horizontal' ? top + sourceY : top + sourceX;
          put(image, x, y, level, level, level);
        }
      }
    }
  }
}

const heartRows = ['0110110', '1111111', '1111111', '1111111', '0111110', '0011100', '0001000'];

function drawHeart(image: PNG, left: number, top: number, scale: number): void {
  for (const [y, row] of heartRows.entries()) {
    for (const [x, value] of [...row].entries()) {
      if (value !== '1') continue;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          put(image, left + x * scale + sx, top + y * scale + sy, 238, 12, 19);
        }
      }
    }
  }
}

function drawHearts(image: PNG, left: number, top: number, scale: number, count: number): void {
  for (let index = 0; index < count; index++) drawHeart(image, left + index * 8 * scale, top, scale);
}

describe('detectHud', () => {
  it.each([1, 2, 3, 4])('infers scale %i and locates a translated horizontal HUD', (scale) => {
    const image = fixture(240 + 182 * scale, 100 + 50 * scale, scale);
    const x = 17 + scale;
    const y = image.height - 22 * scale - 11;
    drawHotbar(image, x, y, scale, 'horizontal');
    drawHearts(image, x + 2 * scale, y - 16 * scale, scale, 10);

    const result = detectHud(image);

    expect(result.scale).toBe(scale);
    expect(result.hotbar).toMatchObject({
      x,
      y,
      width: 182 * scale,
      height: 22 * scale,
      orientation: 'horizontal',
    });
    expect(result.hotbar?.score).toBeGreaterThan(0.57);
    expect(result.hearts).toEqual({
      x: x + 2 * scale,
      y: y - 16 * scale,
      width: 79 * scale,
      height: 7 * scale,
      count: 10,
    });
  });

  it('locates a rotated bar and the compact heart beside either end', () => {
    const image = fixture(420, 560, 91);
    drawHotbar(image, 43, 71, 2, 'vertical');
    drawHeart(image, 43 + 27 * 2, 71 + 174 * 2, 2);

    expect(detectHud(image)).toMatchObject({
      scale: 2,
      hotbar: {
        x: 43,
        y: 71,
        width: 44,
        height: 364,
        orientation: 'vertical',
      },
      hearts: {
        x: 97,
        y: 419,
        width: 14,
        height: 14,
        count: 1,
      },
    });
  });

  it('finds the full health row at the bottom after only the hotbar rotates', () => {
    const image = fixture(854, 480);
    drawHotbar(image, 0, 57, 2, 'vertical');
    drawHearts(image, 246, 450, 2, 10);
    expect(detectHud(image, 2)).toMatchObject({
      hotbar: { orientation: 'vertical' },
      hearts: { x: 246, y: 450, count: 10 },
    });
  });

  it('honors an explicit scale and rejects invalid scales', () => {
    const image = fixture(440, 180, 8);
    drawHotbar(image, 31, 95, 2, 'horizontal');

    expect(detectHud(image, 2)).toMatchObject({ scale: 2, hotbar: { x: 31, y: 95 } });
    expect(detectHud(image, 1)).toEqual({ scale: 1 });
    expect(() => detectHud(image, 0)).toThrow(RangeError);
    expect(() => detectHud(image, 2.5)).toThrow(RangeError);
  });

  it('does not invent a HUD in noise, flat pixels, or a repeated checkerboard', () => {
    const noise = fixture(512, 320, 47);
    const flat = new PNG({ width: 512, height: 320, fill: true });
    const checker = new PNG({ width: 512, height: 320 });
    for (let y = 0; y < checker.height; y++) {
      for (let x = 0; x < checker.width; x++) {
        const level = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0 ? 25 : 180;
        put(checker, x, y, level, level / 2, level / 3);
      }
    }

    expect(detectHud(noise)).toEqual({ scale: 1 });
    expect(detectHud(flat)).toEqual({ scale: 1 });
    expect(detectHud(checker)).toEqual({ scale: 1 });
  });
});
