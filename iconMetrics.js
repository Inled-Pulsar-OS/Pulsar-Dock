// SPDX-License-Identifier: GPL-2.0-or-later
//
// Pure helpers for the "same visual size for every dock icon" feature.
//
// No gi / shell imports on purpose: the module is loaded by the extension
// (gjs) and by the unit tests (node and gjs), so everything here works on
// plain typed arrays and numbers.
//
// Idea: icons are drawn into a square canvas, but how much of that canvas
// holds visible pixels varies a lot (a macOS-style plate fills ~88 %, a flat
// logo 100 %, an old hicolor glyph 70 %). We measure the bounding box of the
// pixels that are really visible (alpha above a threshold, so faint soft
// shadows do not count) and derive the scale that makes the larger side of
// that box equal a common target.

/** Alpha (0..1) a pixel needs to count as content. Ignores diffuse shadows. */
export const ALPHA_THRESHOLD = 0.1;
/** Common visible size, as a fraction of the icon canvas (mode of the theme). */
export const TARGET_OCCUPANCY = 0.88;
/** Never enlarge more than this (a raster would start to look soft). */
export const MAX_SCALE = 1.35;
/** Never shrink more than this (a full-bleed logo must not become tiny). */
export const MIN_SCALE = 0.75;
/** Corrections smaller than this are skipped: not worth a resampled icon. */
export const DEAD_BAND = 0.03;

/**
 * Bounding box of the visible pixels.
 *
 * @param {Uint8Array|Uint8ClampedArray} pixels interleaved samples
 * @param {number} width pixels per row
 * @param {number} height rows
 * @param {number} rowstride bytes per row (>= width * channels)
 * @param {number} channels 3 (no alpha: opaque) or 4 (RGBA, alpha last)
 * @param {number} [threshold] alpha 0..1
 * @returns {{x0:number,y0:number,x1:number,y1:number}|null} inclusive
 *   pixel box, or null when nothing is visible
 */
export function alphaBounds(pixels, width, height, rowstride, channels,
    threshold = ALPHA_THRESHOLD) {
    if (!width || !height)
        return null;
    if (channels < 4)
        return {x0: 0, y0: 0, x1: width - 1, y1: height - 1};

    const min = Math.max(1, Math.round(threshold * 255));
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    for (let y = 0; y < height; y++) {
        const row = y * rowstride;
        let first = -1, last = -1;
        for (let x = 0; x < width; x++) {
            if (pixels[row + x * channels + 3] >= min) {
                if (first < 0)
                    first = x;
                last = x;
            }
        }
        if (first < 0)
            continue;
        if (first < x0)
            x0 = first;
        if (last > x1)
            x1 = last;
        if (y < y0)
            y0 = y;
        y1 = y;
    }
    return x1 < 0 ? null : {x0, y0, x1, y1};
}

/**
 * Express a pixel box as fractions of a square canvas. The image may be
 * smaller than the canvas on one axis (non square icons are fitted and
 * centred, which is also how St paints them).
 *
 * @returns {number[]|null} [x0, y0, x1, y1] in 0..1 (x1/y1 exclusive edge)
 */
export function boundsToFractions(bounds, width, height, canvas) {
    if (!bounds || !canvas)
        return null;
    const offX = (canvas - width) / 2;
    const offY = (canvas - height) / 2;
    return [
        (offX + bounds.x0) / canvas,
        (offY + bounds.y0) / canvas,
        (offX + bounds.x1 + 1) / canvas,
        (offY + bounds.y1 + 1) / canvas,
    ];
}

/**
 * Scale to apply (about the canvas centre) so the visible content measures
 * `target` of the canvas.
 *
 * @param {number[]|null} box [x0,y0,x1,y1] fractions of the canvas
 * @returns {{scale:number, occupancy:number, limited:string|null}}
 *   `limited` says why the ideal scale was not reached: 'max' (would
 *   pixelate), 'min', 'canvas' (content would leave the canvas) or null.
 */
export function computeScale(box, target = TARGET_OCCUPANCY) {
    if (!box)
        return {scale: 1, occupancy: 0, limited: null};
    const [x0, y0, x1, y1] = box;
    const occupancy = Math.max(x1 - x0, y1 - y0);
    if (!(occupancy > 0))
        return {scale: 1, occupancy: 0, limited: null};

    let scale = target / occupancy;
    let limited = null;

    // Scaling is about the centre (0.5): keep every edge inside the canvas,
    // which also keeps soft shadows that sit just outside the box from
    // being cropped when the content is off centre.
    let canvasMax = Infinity;
    for (const e of [x0, y0])
        canvasMax = Math.min(canvasMax, e < 0.5 ? 0.5 / (0.5 - e) : Infinity);
    for (const e of [x1, y1])
        canvasMax = Math.min(canvasMax, e > 0.5 ? 0.5 / (e - 0.5) : Infinity);

    if (scale > MAX_SCALE) {
        scale = MAX_SCALE;
        limited = 'max';
    }
    if (scale > canvasMax) {
        scale = canvasMax;
        limited = 'canvas';
    }
    if (scale < MIN_SCALE) {
        scale = MIN_SCALE;
        limited = 'min';
    }
    if (Math.abs(scale - 1) < DEAD_BAND)
        scale = 1;
    return {scale, occupancy, limited};
}

/** Cache (de)serialisation: compact, versioned, tolerant to garbage. */
export const CACHE_VERSION = 1;
export const CACHE_MAX_ENTRIES = 1500;

/**
 * @param {Map<string,{mtime:number,box:number[]|null}>} map
 * @returns {string}
 */
export function serializeCache(map) {
    const entries = {};
    let n = 0;
    // Keep the most recent entries (Map keeps insertion order).
    const all = [...map.entries()];
    for (const [key, v] of all.slice(Math.max(0, all.length - CACHE_MAX_ENTRIES))) {
        entries[key] = [v.mtime, v.box ? v.box.map(f => Math.round(f * 1000)) : null];
        n++;
    }
    return JSON.stringify({v: CACHE_VERSION, target: TARGET_OCCUPANCY, n, e: entries});
}

/** @returns {Map<string,{mtime:number,box:number[]|null}>} */
export function parseCache(text) {
    const map = new Map();
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        return map;
    }
    if (!data || data.v !== CACHE_VERSION || typeof data.e !== 'object' || !data.e)
        return map;
    for (const [key, v] of Object.entries(data.e)) {
        if (!Array.isArray(v) || !Number.isFinite(v[0]))
            continue;
        let box = null;
        if (Array.isArray(v[1])) {
            if (v[1].length !== 4 || !v[1].every(Number.isFinite))
                continue;
            box = v[1].map(n => n / 1000);
        }
        map.set(key, {mtime: v[0], box});
    }
    return map;
}
