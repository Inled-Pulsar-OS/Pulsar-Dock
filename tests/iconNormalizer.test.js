// Run: gjs -m tests/iconNormalizer.test.js   (no shell; GdkPixbuf + GLib only)
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import {IconNormalizer} from '../iconNormalizer.js';

const dir = GLib.dir_make_tmp('dock-icons-XXXXXX');
const cachePath = `${dir}/cache/metrics.json`;
let failures = 0;
const check = (name, cond, extra = '') => {
    print(`${cond ? 'ok  ' : 'FAIL'} ${name} ${extra}`);
    if (!cond)
        failures++;
};

function png(name, w, h, rect, shadow = null) {
    const pb = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, w, h);
    pb.fill(0x00000000);
    const px = pb.get_pixels().slice();
    const rs = pb.get_rowstride();
    const paint = ([x0, y0, x1, y1], a) => {
        for (let y = y0; y < y1; y++)
            for (let x = x0; x < x1; x++) {
                const o = y * rs + x * 4;
                px[o] = 200; px[o + 1] = 60; px[o + 2] = 60; px[o + 3] = a;
            }
    };
    if (shadow)
        paint(shadow.rect, shadow.alpha);
    paint(rect, 255);
    const out = GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(px), GdkPixbuf.Colorspace.RGB, true, 8, w, h, rs);
    const path = `${dir}/${name}.png`;
    out.savev(path, 'png', [], []);
    return path;
}
function svg(name, w, h, body) {
    const path = `${dir}/${name}.svg`;
    GLib.file_set_contents(path, `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`);
    return path;
}

const files = {
    margin: png('margin', 128, 128, [26, 26, 102, 102]),                 // 76/128 = 59 % -> capped
    margin2: png('margin2', 128, 128, [20, 20, 108, 108]),               // 88/128 = 69 %
    full: png('full', 128, 128, [0, 0, 128, 128]),
    shadow: png('shadow', 128, 128, [24, 24, 104, 104], {rect: [8, 8, 120, 120], alpha: 18}),
    wide: png('wide', 128, 64, [0, 0, 128, 64]),
    svgSmall: svg('svgSmall', 128, 128, '<rect x="32" y="32" width="64" height="64" fill="blue"/>'),
    svgFull: svg('svgFull', 64, 64, '<circle cx="32" cy="32" r="32" fill="green"/>'),
    broken: `${dir}/broken.png`,
};
GLib.file_set_contents(files.broken, 'not an image');

const loop = new GLib.MainLoop(null, false);
const norm = new IconNormalizer({cachePath, resolvePath: g => g.get_file().get_path()});
const gicon = p => Gio.FileIcon.new(Gio.File.new_for_path(p));
const results = {};
let pending = 0;
for (const [k, p] of Object.entries(files)) {
    pending++;
    const first = norm.factorFor(gicon(p), s => {
        results[k] = s;
        if (--pending === 0)
            loop.quit();
    });
    check(`${k}: first answer is immediate and neutral`, first === 1);
}
loop.run();

const near = (a, b, e = 0.02) => Math.abs(a - b) < e;
check('margin capped at 1.35', near(results.margin, 1.35, 1e-9), results.margin);
check('margin2 -> 0.88/0.6875', near(results.margin2, 0.88 / 0.6875), results.margin2);
check('full shrinks to 0.88', near(results.full, 0.88), results.full);
check('soft shadow ignored (0.88/0.625=1.408 -> cap 1.35)', near(results.shadow, 1.35, 1e-9), results.shadow);
check('wide icon measured on its larger side', near(results.wide, 0.88), results.wide);
check('svg small (50 %) capped', near(results.svgSmall, 1.35, 1e-9), results.svgSmall);
check('svg full circle', near(results.svgFull, 0.88), results.svgFull);
check('broken file falls back to 1', results.broken === 1);

// Same visible size after the factor, for the non-capped ones
const vis = {m2: 0.6875 * results.margin2, full: 1 * results.full, wide: 1 * results.wide};
check('visible sizes equal', near(vis.m2, vis.full, 0.01) && near(vis.full, vis.wide, 0.01), JSON.stringify(vis));

// Persistence: a second instance answers synchronously from disk.
norm.destroy();
check('cache file written', GLib.file_test(cachePath, GLib.FileTest.EXISTS));
const again = new IconNormalizer({cachePath, resolvePath: g => g.get_file().get_path()});
check('second run is synchronous', near(again.factorFor(gicon(files.full)), 0.88));

// Changed file invalidates its entry
GLib.usleep(1100000);
png('full', 128, 128, [32, 32, 96, 96]);
const third = new IconNormalizer({cachePath, resolvePath: g => g.get_file().get_path()});
check('modified file is re-measured', third.factorFor(gicon(files.full), () => {}) === 1);
third.destroy();
again.destroy();
GLib.spawn_command_line_sync(`rm -rf ${dir}`);
print(failures ? `${failures} FAILED` : 'all passed');
imports.system.exit(failures ? 1 : 0);
