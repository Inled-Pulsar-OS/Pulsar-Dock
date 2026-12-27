// SPDX-License-Identifier: GPL-2.0-or-later
//
// Shell side of "all dock icons have the same visual size".
//
// Given the GIcon a dock icon is going to paint, it answers with the scale
// that evens out its visible size (see iconMetrics.js for the maths):
//
//  - the answer is synchronous and comes from an in-memory map backed by
//    ~/.cache/pulsar/dock-icon-metrics.json, so painting an icon never waits;
//  - an icon that was never measured gets 1 right away and is measured in the
//    background (file read and decode run on gio/gdk-pixbuf worker threads,
//    one icon at a time; the pixel scan is ~10k bytes), then `onChange` is
//    called with the final factor;
//  - nothing here runs per frame.
//
// Cache key is the resolved file path plus its mtime, so a changed icon theme
// (or the Clear/Tinted generator rewriting its files) is measured again.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';

import {
    alphaBounds, boundsToFractions, computeScale, parseCache, serializeCache,
} from './iconMetrics.js';

const REF_SIZE = 96;           // px the icon is rendered at to be measured
const SAVE_DELAY_SECONDS = 10; // debounce for the persistent cache

const DEFAULT_CACHE_PATH = GLib.build_filenamev(
    [GLib.get_user_cache_dir(), 'pulsar', 'dock-icon-metrics.json']);

export class IconNormalizer {
    /**
     * @param {object} [opts]
     * @param {(gicon: Gio.Icon) => (string|null)} opts.resolvePath file the
     *   dock will paint for this icon (null: do not touch the icon)
     * @param {string} [opts.cachePath]
     */
    constructor({resolvePath, cachePath = DEFAULT_CACHE_PATH} = {}) {
        this._resolvePath = resolvePath ?? defaultResolve;
        this._cachePath = cachePath;
        this._cache = new Map();
        this._verified = new Set();
        this._waiting = new Map();   // path -> [callbacks]
        this._queue = [];
        this._busy = false;
        this._dirty = false;
        this._saveId = 0;
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;
        this._load();
    }

    /**
     * Scale to apply to the icon now. If the icon still has to be measured
     * returns 1 and calls onChange(scale) once it is known (and only then).
     *
     * @param {Gio.Icon|null} gicon
     * @param {(scale:number)=>void} [onChange]
     * @returns {number}
     */
    factorFor(gicon, onChange) {
        if (this._destroyed || !gicon)
            return 1;
        let path;
        try {
            path = this._resolvePath(gicon);
        } catch {
            return 1;
        }
        if (!path)
            return 1;

        const mtime = this._verify(path);
        if (mtime === null)
            return 1;
        const entry = this._cache.get(path);
        if (entry)
            return computeScale(entry.box).scale;

        if (onChange) {
            const list = this._waiting.get(path);
            if (list) {
                list.push(onChange);
                return 1;
            }
            this._waiting.set(path, [onChange]);
        } else if (!this._waiting.has(path)) {
            this._waiting.set(path, []);
        } else {
            return 1;
        }
        this._queue.push({path, mtime});
        this._pump();
        return 1;
    }

    /** Scale for an already measured file path (tests, diagnostics). */
    cached(path) {
        const e = this._cache.get(path);
        return e ? computeScale(e.box) : null;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        this._cancellable.cancel();
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }
        if (this._dirty)
            this._saveSync();
        this._queue = [];
        this._waiting.clear();
        this._cache.clear();
    }

    // Returns the file mtime, or null if the file cannot be read. Drops a
    // cached entry whose file changed. Checked once per path per session.
    _verify(path) {
        let mtime;
        try {
            const info = Gio.File.new_for_path(path)
                .query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
            mtime = info.get_attribute_uint64('time::modified');
        } catch {
            return null;
        }
        if (!this._verified.has(path)) {
            this._verified.add(path);
            const entry = this._cache.get(path);
            if (entry && entry.mtime !== mtime)
                this._cache.delete(path);
        }
        return mtime;
    }

    _pump() {
        if (this._busy || this._destroyed)
            return;
        const job = this._queue.shift();
        if (!job)
            return;
        this._busy = true;
        this._measure(job.path, (box, ok) => {
            this._busy = false;
            if (this._destroyed)
                return;
            // A failed decode is remembered too, or we would retry forever.
            this._cache.set(job.path, {mtime: job.mtime, box: ok ? box : null});
            this._scheduleSave();
            const scale = computeScale(ok ? box : null).scale;
            const callbacks = this._waiting.get(job.path) ?? [];
            this._waiting.delete(job.path);
            for (const cb of callbacks) {
                try {
                    cb(scale);
                } catch (e) {
                    console.error(`Pulsar Dock: icon normalizer callback: ${e}`);
                }
            }
            // Let the shell breathe between two icons.
            GLib.idle_add(GLib.PRIORITY_LOW, () => {
                this._pump();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _measure(path, done) {
        const file = Gio.File.new_for_path(path);
        file.read_async(GLib.PRIORITY_LOW, this._cancellable, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
            } catch {
                done(null, false);
                return;
            }
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                stream, REF_SIZE, REF_SIZE, true, this._cancellable, (_src, res2) => {
                    stream.close_async(GLib.PRIORITY_LOW, null, null);
                    let pixbuf;
                    try {
                        pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(res2);
                    } catch {
                        done(null, false);
                        return;
                    }
                    try {
                        const w = pixbuf.get_width();
                        const h = pixbuf.get_height();
                        const bounds = alphaBounds(pixbuf.get_pixels(), w, h,
                            pixbuf.get_rowstride(),
                            pixbuf.get_has_alpha() ? pixbuf.get_n_channels() : 3);
                        done(boundsToFractions(bounds, w, h, REF_SIZE), true);
                    } catch {
                        done(null, false);
                    }
                });
        });
    }

    _load() {
        try {
            const [ok, bytes] = GLib.file_get_contents(this._cachePath);
            if (ok)
                this._cache = parseCache(new TextDecoder().decode(bytes));
        } catch {
            // No cache yet: fine.
        }
    }

    _scheduleSave() {
        this._dirty = true;
        if (this._saveId)
            return;
        this._saveId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, SAVE_DELAY_SECONDS, () => {
            this._saveId = 0;
            this._saveSync();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Tiny file (a few KB); written atomically.
    _saveSync() {
        this._dirty = false;
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(this._cachePath), 0o755);
            Gio.File.new_for_path(this._cachePath).replace_contents(
                new TextEncoder().encode(serializeCache(this._cache)),
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.warn(`Pulsar Dock: cannot save icon metrics: ${e.message}`);
        }
    }
}

// Without a theme resolver only absolute file icons are handled.
function defaultResolve(gicon) {
    if (gicon instanceof Gio.FileIcon)
        return gicon.get_file().get_path();
    return null;
}

/**
 * Resolver for the dock: FileIcon paths as they are; themed icons through the
 * shell's St.IconTheme, always at the same lookup size so the same file is
 * measured whatever size the dock is at. Symbolic icons are left alone.
 *
 * @param {St.IconTheme} iconTheme
 * @returns {(gicon: Gio.Icon) => (string|null)}
 */
export function makeThemeResolver(iconTheme) {
    return gicon => {
        if (gicon instanceof Gio.FileIcon)
            return gicon.get_file().get_path();
        if (gicon instanceof Gio.ThemedIcon) {
            const names = gicon.get_names().filter(n => !n.endsWith('-symbolic'));
            if (!names.length)
                return null;
            return iconTheme.choose_icon(names, 128, 0)?.get_filename?.() ?? null;
        }
        return null;
    };
}
