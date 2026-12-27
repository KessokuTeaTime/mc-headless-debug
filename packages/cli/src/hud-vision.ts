import type { PNG } from 'pngjs';

export interface HudHotbar {
  x: number;
  y: number;
  width: number;
  height: number;
  orientation: 'horizontal' | 'vertical';
  score: number;
}

export interface HudHearts {
  x: number;
  y: number;
  width: number;
  height: number;
  count: number;
}

export interface HudDetection {
  hotbar?: HudHotbar;
  hearts?: HudHearts;
  scale: number;
}

type Rotation = 0 | 1 | -1;

interface Candidate {
  x: number;
  y: number;
  scale: number;
  rotation: Rotation;
  score: number;
}

interface RedComponent {
  x: number;
  y: number;
  width: number;
  height: number;
  area: number;
}

const HOTBAR_WIDTH = 182;
const HOTBAR_HEIGHT = 22;
const MIN_HOTBAR_SCORE = 0.57;
const ADJACENT_X = [-1, 1, 0, 0] as const;
const ADJACENT_Y = [0, 0, -1, 1] as const;
const FAST_SEPARATOR_SLOTS = [2, 5, 8] as const;
const FAST_RAIL_SLOTS = [2, 7] as const;
const SEPARATOR_ROWS = [6, 10, 14] as const;
const FIDELITY_SLOTS = [2, 4, 6, 8] as const;
const FIDELITY_ROWS = [1, 9, 19] as const;
const ROTATIONS = [0, 1, -1] as const;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function pixelIndex(
  imageWidth: number,
  x: number,
  y: number,
  scale: number,
  rotation: Rotation,
  u: number,
  v: number,
): number {
  const sourceX = u * scale;
  const sourceY = v * scale;
  if (rotation === 0) {
    return ((y + sourceY) * imageWidth + x + sourceX) * 4;
  }
  if (rotation === 1) {
    return ((y + sourceX) * imageWidth + x + (HOTBAR_HEIGHT - v - 1) * scale) * 4;
  }
  return ((y + (HOTBAR_WIDTH - u - 1) * scale) * imageWidth + x + sourceY) * 4;
}

function luminance(data: Buffer, index: number): number {
  return (data[index]! * 3 + data[index + 1]! * 4 + data[index + 2]!) / 8;
}

function colorDifference(data: Buffer, first: number, second: number): number {
  return (
    (Math.abs(data[first]! - data[second]!) +
      Math.abs(data[first + 1]! - data[second + 1]!) +
      Math.abs(data[first + 2]! - data[second + 2]!)) /
    3
  );
}

function grayness(data: Buffer, index: number): number {
  const high = Math.max(data[index]!, data[index + 1]!, data[index + 2]!);
  const low = Math.min(data[index]!, data[index + 1]!, data[index + 2]!);
  return clamp01(1 - (high - low) / 48);
}

function fastCandidateScore(image: PNG, x: number, y: number, scale: number, rotation: Rotation): number {
  let score = 0;
  for (const slot of FAST_SEPARATOR_SLOTS) {
    const separator = pixelIndex(image.width, x, y, scale, rotation, slot * 20 - 1, 9);
    const interior = pixelIndex(image.width, x, y, scale, rotation, slot * 20 + 5, 9);
    score += Math.max(0, luminance(image.data, separator) - luminance(image.data, interior));
  }
  for (const slot of FAST_RAIL_SLOTS) {
    const u = slot * 20 + 10;
    const top = pixelIndex(image.width, x, y, scale, rotation, u, 1);
    const middle = pixelIndex(image.width, x, y, scale, rotation, u, 6);
    const bottom = pixelIndex(image.width, x, y, scale, rotation, u, 19);
    score += Math.max(0, luminance(image.data, top) - luminance(image.data, middle));
    score += Math.max(0, luminance(image.data, bottom) - luminance(image.data, middle));
  }
  return score / 7;
}

function candidateScore(image: PNG, x: number, y: number, scale: number, rotation: Rotation): number {
  const data = image.data;
  let separatorContrast = 0;
  let separatorPhase = 0;
  let separatorGrayness = 0;
  let separatorPattern = 0;
  let separatorSamples = 0;

  for (let slot = 1; slot <= 8; slot++) {
    const u = slot * 20 - 1;
    for (const v of SEPARATOR_ROWS) {
      const first = pixelIndex(image.width, x, y, scale, rotation, u, v);
      const second = pixelIndex(image.width, x, y, scale, rotation, u + 1, v);
      const third = pixelIndex(image.width, x, y, scale, rotation, u + 2, v);
      const fourth = pixelIndex(image.width, x, y, scale, rotation, u + 3, v);
      const inside = pixelIndex(image.width, x, y, scale, rotation, u + 5, v);
      separatorContrast += clamp01(
        (Math.max(colorDifference(data, first, inside), colorDifference(data, third, inside)) - 14) / 105,
      );
      separatorPhase += clamp01(
        ((luminance(data, first) + luminance(data, third)) / 2 - luminance(data, inside) - 8) / 100,
      );
      separatorGrayness += (grayness(data, first) + grayness(data, third)) / 2;
      separatorPattern += clamp01(
        ((luminance(data, first) + luminance(data, third)) / 2 -
          (luminance(data, second) + luminance(data, fourth)) / 2 -
          4) /
          38,
      );
      separatorSamples++;
    }
  }

  let railPhase = 0;
  let railGrayness = 0;
  let railPattern = 0;
  let railSamples = 0;
  for (let slot = 0; slot < 9; slot++) {
    const u = slot * 20 + 10;
    const middleTop = pixelIndex(image.width, x, y, scale, rotation, u, 6);
    const middleBottom = pixelIndex(image.width, x, y, scale, rotation, u, 15);
    const top = pixelIndex(image.width, x, y, scale, rotation, u, 1);
    const topMiddle = pixelIndex(image.width, x, y, scale, rotation, u, 2);
    const topInside = pixelIndex(image.width, x, y, scale, rotation, u, 3);
    const bottom = pixelIndex(image.width, x, y, scale, rotation, u, 19);
    const bottomMiddle = pixelIndex(image.width, x, y, scale, rotation, u, 20);
    const bottomOutside = pixelIndex(image.width, x, y, scale, rotation, u, 21);
    railPhase += clamp01((luminance(data, top) - luminance(data, middleTop) - 8) / 100);
    railPhase += clamp01((luminance(data, bottom) - luminance(data, middleBottom) - 8) / 100);
    railPattern += clamp01((luminance(data, top) - luminance(data, topMiddle) - 8) / 55);
    railPattern += clamp01((luminance(data, topMiddle) - luminance(data, topInside) - 8) / 55);
    railPattern += clamp01((luminance(data, bottom) - luminance(data, bottomMiddle) - 5) / 45);
    railPattern += clamp01((luminance(data, bottomMiddle) - luminance(data, bottomOutside) - 5) / 55);
    railGrayness += grayness(data, top) + grayness(data, bottom);
    railSamples += 2;
  }

  let fidelity = 1;
  if (scale > 1) {
    let difference = 0;
    let samples = 0;
    for (const slot of FIDELITY_SLOTS) {
      for (const v of FIDELITY_ROWS) {
        const u = slot * 20 - 1;
        const center = pixelIndex(image.width, x, y, scale, rotation, u, v);
        difference += colorDifference(data, center, center + 4);
        difference += colorDifference(data, center, center + image.width * 4);
        samples += 2;
      }
    }
    fidelity = clamp01(1 - difference / samples / 24);
  }

  return (
    (0.25 * separatorContrast) / separatorSamples +
    (0.2 * separatorPhase) / separatorSamples +
    (0.18 * railPhase) / railSamples +
    (0.16 * separatorPattern) / separatorSamples +
    (0.1 * railPattern) / (railSamples * 2) +
    (0.05 * (separatorGrayness / separatorSamples + railGrayness / railSamples)) / 2 +
    0.06 * fidelity
  );
}

function findHotbar(image: PNG, scales: readonly number[]): Candidate | undefined {
  let best: Candidate | undefined;
  for (const scale of scales) {
    for (const rotation of ROTATIONS) {
      const width = (rotation === 0 ? HOTBAR_WIDTH : HOTBAR_HEIGHT) * scale;
      const height = (rotation === 0 ? HOTBAR_HEIGHT : HOTBAR_WIDTH) * scale;
      if (width > image.width || height > image.height) continue;

      for (let y = 0; y <= image.height - height; y++) {
        for (let x = 0; x <= image.width - width; x++) {
          if (fastCandidateScore(image, x, y, scale, rotation) < 33) continue;
          const score = candidateScore(image, x, y, scale, rotation);
          if (best === undefined || score > best.score) {
            best = { x, y, scale, rotation, score };
          }
        }
      }
    }
  }
  return best !== undefined && best.score >= MIN_HOTBAR_SCORE ? best : undefined;
}

function isHeartRed(data: Buffer, index: number): boolean {
  const red = data[index]!;
  const green = data[index + 1]!;
  const blue = data[index + 2]!;
  return red >= 145 && green <= 58 && blue <= 58 && red >= green * 2.5 && red >= blue * 2.5;
}

function redComponents(image: PNG, left: number, top: number, right: number, bottom: number): RedComponent[] {
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return [];

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  const components: RedComponent[] = [];
  for (let localY = 0; localY < height; localY++) {
    for (let localX = 0; localX < width; localX++) {
      const origin = localY * width + localX;
      const imageIndex = ((top + localY) * image.width + left + localX) * 4;
      if (visited[origin] !== 0 || !isHeartRed(image.data, imageIndex)) continue;

      let head = 0;
      let tail = 1;
      let area = 0;
      let minX = localX;
      let maxX = localX;
      let minY = localY;
      let maxY = localY;
      queue[0] = origin;
      visited[origin] = 1;
      while (head < tail) {
        const current = queue[head++]!;
        const y = Math.floor(current / width);
        const x = current - y * width;
        area++;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);

        for (let direction = 0; direction < 4; direction++) {
          const nextX = x + ADJACENT_X[direction]!;
          const nextY = y + ADJACENT_Y[direction]!;
          if (nextX < 0 || nextY < 0 || nextX >= width || nextY >= height) continue;
          const next = nextY * width + nextX;
          if (visited[next] !== 0) continue;
          const nextImage = ((top + nextY) * image.width + left + nextX) * 4;
          if (!isHeartRed(image.data, nextImage)) continue;
          visited[next] = 1;
          queue[tail++] = next;
        }
      }
      components.push({
        x: left + minX,
        y: top + minY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
        area,
      });
    }
  }
  return components;
}

function heartLike(component: RedComponent, scale: number): boolean {
  const unit = scale * scale;
  const ratio = component.width / component.height;
  return (
    component.width >= 5 * scale &&
    component.width <= 9 * scale &&
    component.height >= 5 * scale &&
    component.height <= 9 * scale &&
    component.area >= 18 * unit &&
    component.area <= 58 * unit &&
    ratio >= 0.7 &&
    ratio <= 1.35
  );
}

function bounds(components: readonly RedComponent[]): HudHearts {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = 0;
  let bottom = 0;
  for (const component of components) {
    left = Math.min(left, component.x);
    top = Math.min(top, component.y);
    right = Math.max(right, component.x + component.width);
    bottom = Math.max(bottom, component.y + component.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top, count: components.length };
}

function findHeartRow(image: PNG, hotbar: HudHotbar, scale: number): HudHearts | undefined {
  // Rotating the bar does not imply the health row moved with it.
  const horizontal = hotbar.orientation === 'horizontal';
  const start = horizontal ? hotbar.x : Math.floor((image.width - HOTBAR_WIDTH * scale) / 2);
  const bottom = horizontal ? hotbar.y : image.height;
  const left = Math.max(0, start - 4 * scale);
  const right = Math.min(image.width, start + 96 * scale);
  const top = Math.max(0, bottom - 32 * scale);
  const candidates = redComponents(image, left, top, right, bottom)
    .filter((component) => heartLike(component, scale))
    .sort((first, second) => first.x - second.x || first.y - second.y);

  let best: RedComponent[] = [];
  for (let start = 0; start < candidates.length; start++) {
    const group: RedComponent[] = [candidates[start]!];
    let previous = candidates[start]!;
    for (let index = start + 1; index < candidates.length && group.length < 10; index++) {
      const candidate = candidates[index]!;
      const pitchError = Math.abs(candidate.x - previous.x - 8 * scale);
      const rowError = Math.abs(candidate.y - previous.y);
      if (pitchError <= Math.max(1, scale >> 1) && rowError <= Math.max(1, scale >> 1)) {
        group.push(candidate);
        previous = candidate;
      }
    }
    if (group.length > best.length) best = group;
  }
  return best.length >= 3 ? bounds(best) : undefined;
}

function findVerticalHeart(image: PNG, hotbar: HudHotbar, scale: number): HudHearts | undefined {
  const padding = 36 * scale;
  const left = Math.max(0, hotbar.x - padding);
  const top = Math.max(0, hotbar.y - padding);
  const right = Math.min(image.width, hotbar.x + hotbar.width + padding);
  const bottom = Math.min(image.height, hotbar.y + hotbar.height + padding);
  const candidates = redComponents(image, left, top, right, bottom).filter((component) =>
    heartLike(component, scale),
  );

  let best: RedComponent | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const centerX = candidate.x + candidate.width / 2;
    const centerY = candidate.y + candidate.height / 2;
    const sideDistance =
      centerX < hotbar.x
        ? hotbar.x - centerX
        : centerX > hotbar.x + hotbar.width
          ? centerX - hotbar.x - hotbar.width
          : 0;
    const endDistance = Math.min(Math.abs(centerY - hotbar.y), Math.abs(centerY - hotbar.y - hotbar.height));
    if (sideDistance > 30 * scale || endDistance > 30 * scale) continue;
    const distance = sideDistance + endDistance;
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best === undefined ? undefined : bounds([best]);
}

/** Locate the default nine-slot HUD bar and its full red health icons. */
export function detectHud(image: PNG, scale?: number): HudDetection {
  if (scale !== undefined && (!Number.isInteger(scale) || scale < 1 || scale > 4)) {
    throw new RangeError('HUD scale must be an integer from 1 to 4');
  }
  const scales = scale === undefined ? [1, 2, 3, 4] : [scale];
  const candidate = findHotbar(image, scales);
  const detectedScale = candidate?.scale ?? scale ?? 1;
  if (candidate === undefined) return { scale: detectedScale };

  const orientation = candidate.rotation === 0 ? 'horizontal' : 'vertical';
  const hotbar: HudHotbar = {
    x: candidate.x,
    y: candidate.y,
    width: (orientation === 'horizontal' ? HOTBAR_WIDTH : HOTBAR_HEIGHT) * candidate.scale,
    height: (orientation === 'horizontal' ? HOTBAR_HEIGHT : HOTBAR_WIDTH) * candidate.scale,
    orientation,
    score: candidate.score,
  };
  const hearts =
    findHeartRow(image, hotbar, candidate.scale) ??
    (orientation === 'vertical' ? findVerticalHeart(image, hotbar, candidate.scale) : undefined);
  return hearts === undefined
    ? { hotbar, scale: candidate.scale }
    : { hotbar, hearts, scale: candidate.scale };
}
