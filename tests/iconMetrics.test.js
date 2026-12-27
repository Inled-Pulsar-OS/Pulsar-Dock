// Run: node --test tests/   (pure logic, no gnome-shell involved)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    alphaBounds, boundsToFractions, computeScale, serializeCache, parseCache,
    MAX_SCALE, MIN_SCALE, TARGET_OCCUPANCY,
} from '../iconMetrics.js';

const N = 96;

/** RGBA canvas with a filled rect (and optional soft alpha ring). */
function canvas({w = N, h = N, rect, alpha = 255, stride = 0, shadow = null}) {
    const rs = stride || w * 4;
    const px = new Uint8Array(rs * h);
    const fill = (x0, y0, x1, y1, a) => {
        for (let y = y0; y < y1; y++)
            for (let x = x0; x < x1; x++)
                px[y * rs + x * 4 + 3] = a;
    };
    if (shadow)
        fill(...shadow.rect, shadow.alpha);
    fill(...rect, alpha);
    return {px, w, h, rs};
}
const occ = (c, th) => {
    const b = alphaBounds(c.px, c.w, c.h, c.rs, 4, th);
    return computeScale(boundsToFractions(b, c.w, c.h, N));
};

test('margin vs no margin: both land on the same visible size', () => {
    const margin = canvas({rect: [16, 16, 80, 80]});   // 64/96 = 67 %
    const full = canvas({rect: [0, 0, 96, 96]});       // 100 %
    const a = occ(margin), b = occ(full);
    assert.ok(Math.abs(a.occupancy - 64 / 96) < 1e-9);
    assert.equal(b.occupancy, 1);
    assert.ok(Math.abs(a.occupancy * a.scale - TARGET_OCCUPANCY) < 1e-9);
    assert.ok(Math.abs(b.occupancy * b.scale - TARGET_OCCUPANCY) < 1e-9);
});

test('already at target: no resample (dead band)', () => {
    const c = canvas({rect: [6, 6, 90, 90]});          // 84/96 = 87.5 %
    assert.equal(occ(c).scale, 1);
});

test('tiny glyph is capped at MAX_SCALE and reported', () => {
    const c = canvas({rect: [40, 40, 56, 56]});
    const r = occ(c);
    assert.equal(r.scale, MAX_SCALE);
    assert.equal(r.limited, 'max');
});

test('soft shadow below the threshold does not count as content', () => {
    const c = canvas({rect: [16, 16, 80, 80], shadow: {rect: [4, 4, 92, 92], alpha: 20}});
    const r = occ(c);                                   // 64/96
    assert.ok(Math.abs(r.occupancy - 64 / 96) < 1e-9);
    // with a threshold of 0 the shadow would be taken for content
    const raw = alphaBounds(c.px, c.w, c.h, c.rs, 4, 0.001);
    assert.equal(raw.x0, 4);
});

test('opaque shadow counts: scale never crops it', () => {
    const c = canvas({rect: [20, 20, 70, 70], shadow: {rect: [14, 14, 96, 96], alpha: 200}});
    const b = boundsToFractions(alphaBounds(c.px, c.w, c.h, c.rs, 4), c.w, c.h, N);
    const r = computeScale(b);
    const [x0, y0, x1, y1] = b.map(f => 0.5 + (f - 0.5) * r.scale);
    for (const e of [x0, y0, x1, y1])
        assert.ok(e >= -1e-9 && e <= 1 + 1e-9, `edge ${e} inside the canvas`);
});

test('off-centre content is limited by the canvas, not cropped', () => {
    const c = canvas({rect: [0, 30, 40, 70]});          // sticks to the left edge
    const r = occ(c);
    assert.equal(r.limited === 'canvas' || r.scale === 1, true);
    assert.ok(r.scale <= 1.0000001);
});

test('non square icon (wide) is fitted and centred like St does', () => {
    const w = 96, h = 48;
    const c = canvas({w, h, rect: [0, 0, 96, 48]});
    const b = boundsToFractions(alphaBounds(c.px, w, h, c.rs, 4), w, h, N);
    assert.deepEqual(b.map(f => +f.toFixed(3)), [0, 0.25, 1, 0.75]);
    assert.equal(computeScale(b).occupancy, 1);
    assert.ok(Math.abs(computeScale(b).scale - TARGET_OCCUPANCY) < 1e-9);
});

test('rowstride larger than width*4 is honoured', () => {
    const c = canvas({rect: [10, 10, 50, 50], stride: N * 4 + 8});
    const b = alphaBounds(c.px, c.w, c.h, c.rs, 4);
    assert.deepEqual(b, {x0: 10, y0: 10, x1: 49, y1: 49});
});

test('fully transparent / no alpha channel', () => {
    const c = canvas({rect: [0, 0, 0, 0]});
    assert.equal(alphaBounds(c.px, c.w, c.h, c.rs, 4), null);
    assert.equal(computeScale(null).scale, 1);
    assert.deepEqual(alphaBounds(new Uint8Array(12), 2, 2, 6, 3), {x0: 0, y0: 0, x1: 1, y1: 1});
});

test('full-bleed logo shrinks to the target, never below MIN_SCALE', () => {
    const r = computeScale([0, 0, 1, 1]);
    assert.ok(Math.abs(r.scale - 0.88) < 1e-9);
    const t = computeScale([0, 0, 1, 1], 0.5);
    assert.equal(t.scale, MIN_SCALE);
    assert.equal(t.limited, 'min');
});

test('cache round trip and garbage tolerance', () => {
    const m = new Map([['/a.png', {mtime: 5, box: [0.1, 0.1, 0.9, 0.9]}], ['/b.svg', {mtime: 6, box: null}]]);
    const back = parseCache(serializeCache(m));
    assert.deepEqual(back.get('/a.png').box, [0.1, 0.1, 0.9, 0.9]);
    assert.equal(back.get('/b.svg').box, null);
    assert.equal(parseCache('not json').size, 0);
    assert.equal(parseCache('{"v":99,"e":{}}').size, 0);
    assert.equal(parseCache('{"v":1,"e":{"x":[1,[1,2]]}}').size, 0);
});
