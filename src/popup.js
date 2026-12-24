"use strict";

// Firefox exposes promise-based `browser`; Chromium exposes `chrome` (promise-based under MV3).
const api = globalThis.browser ?? globalThis.chrome;

const MAGIC_KEY = "__localStorageTransfer__";
const PAYLOAD_VERSION = 2;
const ORIGIN_SELECTIONS_KEY = "stateMoverOriginSelections";
const KEY_CACHE_PREFIX = "stateMoverKeys:";
const KEY_CACHE_INDEX = "stateMoverKeyIndex";
const KEY_CACHE_ORIGINS = 25;
const KEY_CACHE_PER_ORIGIN = 500;
const AREAS = ["local", "session"];

// A page whose main thread is busy answers an injected script late or not at
// all. Every call is bounded so the popup reports instead of hanging.
const TIMEOUT = { collect: 4000, values: 8000, write: 8000, storage: 2500 };

// Longer values are cut in the preview only; exports always carry the whole value.
const MAX_PREVIEW = 20_000;

// Above this, building a row per key costs more than it returns. Filtering
// still reaches everything.
const MAX_ROWS = 400;

// Pages where no extension may inject a script; injection there fails with an opaque error.
const BLOCKED_URL = /^(chrome|edge|brave|opera|about|moz-extension|chrome-extension|view-source|devtools|file):|^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|addons\.mozilla\.org|microsoftedge\.microsoft\.com)/;

const el = (id) => document.getElementById(id);
const ui = {
    origin: el("originLabel"),
    error: el("pageError"),
    workspace: el("workspace"),
    tabLocal: el("tabLocal"),
    tabSession: el("tabSession"),
    countLocal: el("localCount"),
    countSession: el("sessionCount"),
    filter: el("filterInput"),
    selectAll: el("selectAllBtn"),
    selectNone: el("selectNoneBtn"),
    list: el("keyList"),
    summary: el("selectionSummary"),
    copy: el("copyBtn"),
    download: el("downloadBtn"),
    playwright: el("playwrightBtn"),
    importData: el("importData"),
    importNote: el("importNote"),
    importBtn: el("importBtn"),
    reload: el("reloadAfterImport"),
    loadFile: el("loadFileBtn"),
    fileInput: el("fileInput"),
    listNote: el("listNote"),
    loadStat: el("loadStat"),
    refresh: el("refreshBtn"),
    toast: el("toast"),
};

const state = {
    tabId: null,
    origin: "",
    // Private windows leave no trace, so nothing about them is stored.
    incognito: false,
    area: "local",
    filter: "",
    keys: { local: [], session: [] },
    selected: { local: new Set(), session: new Set() },
    // Bumped on every reload so a slow reply cannot overwrite newer state.
    generation: 0,
    // True once the page itself has answered, as opposed to the cached list.
    liveLoaded: false,
    selectionLoaded: false,
};

// --- Injected page functions (serialised by executeScript, so no closures) ---

function pageCollectKeys() {
    const read = (store) => {
        const out = [];
        for (const name of Object.keys(store)) {
            const value = store.getItem(name);
            // UTF-16 code units are what the browser charges against the
            // origin's quota, and reading .length allocates nothing - encoding
            // every value here would copy the whole store to measure it.
            out.push({ name, size: (value ? value.length : 0) * 2 });
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
    };
    const safe = (fn) => {
        try {
            return fn();
        } catch {
            return []; // storage access can be blocked by site policy
        }
    };
    return {
        origin: location.origin,
        local: safe(() => read(localStorage)),
        session: safe(() => read(sessionStorage)),
    };
}

function pageReadValues(localKeys, sessionKeys) {
    const grab = (getStore, names) => {
        const out = {};
        if (!names.length) return out;
        const store = getStore();
        for (const name of names) {
            try {
                const value = store.getItem(name);
                if (value !== null) out[name] = value;
            } catch {
                /* unreadable key - skip */
            }
        }
        return out;
    };
    return {
        local: grab(() => localStorage, localKeys),
        session: grab(() => sessionStorage, sessionKeys),
    };
}

function pageWriteValues(localEntries, sessionEntries) {
    const undo = [];
    const put = (getStore, entries) => {
        if (!entries.length) return 0;
        const store = getStore();
        for (const [name, value] of entries) {
            undo.push([store, name, store.getItem(name)]);
            store.setItem(name, value);
        }
        return entries.length;
    };
    try {
        return {
            local: put(() => localStorage, localEntries),
            session: put(() => sessionStorage, sessionEntries),
        };
    } catch (e) {
        // Free the space first, or restoring the old values can hit the quota too.
        for (const [store, name] of undo) store.removeItem(name);
        for (const [store, name, old] of undo) if (old !== null) store.setItem(name, old);
        const reason = e && e.name === "QuotaExceededError" ? "Storage quota exceeded." : String(e);
        return { error: `${reason} Nothing was changed.` };
    }
}

// --- Plumbing ---

class TimeoutError extends Error {
    constructor(what) {
        super(`The page did not respond within the time allowed (${what}).`);
        this.name = "TimeoutError";
    }
}

function withTimeout(promise, ms, what) {
    let timer;
    return Promise.race([
        Promise.resolve(promise).finally(() => clearTimeout(timer)),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new TimeoutError(what)), ms);
        }),
    ]);
}

async function runInPage(func, args = [], ms = TIMEOUT.values, what = "reading storage") {
    const results = await withTimeout(
        api.scripting.executeScript({ target: { tabId: state.tabId }, func, args }),
        ms,
        what,
    );
    return results?.[0]?.result;
}

// Nothing kept in extension storage is worth blocking the popup for.
async function storageGet(area, keys, fallback = {}) {
    try {
        return await withTimeout(api.storage[area].get(keys), TIMEOUT.storage, `${area} storage`);
    } catch {
        return fallback;
    }
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let toastTimer;
function toast(message, isError = false) {
    ui.toast.textContent = message;
    ui.toast.classList.toggle("is-error", isError);
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        ui.toast.hidden = true;
    }, isError ? 6000 : 2600);
}

// A blocking problem, with a way out of it rather than a dead popup.
function fatal(message, action) {
    ui.error.textContent = "";

    const text = document.createElement("p");
    text.className = "banner-text";
    text.textContent = message;
    ui.error.append(text);

    if (action) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "banner-btn";
        button.textContent = action.label;
        button.addEventListener("click", () => {
            button.disabled = true;
            Promise.resolve(action.run()).catch(() => {
                button.disabled = false;
            });
        });
        ui.error.append(button);
    }

    ui.error.hidden = false;
    ui.workspace.hidden = true;
}

function clearFatal() {
    ui.error.hidden = true;
    ui.error.textContent = "";
    ui.workspace.hidden = false;
}

function setNote(message, plain = false) {
    ui.listNote.textContent = "";
    if (!message) {
        ui.listNote.hidden = true;
        return;
    }

    const text = document.createElement("span");
    text.textContent = message;
    ui.listNote.append(text);

    if (!plain) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "link-btn";
        retry.textContent = "Retry";
        retry.addEventListener("click", loadPage);
        ui.listNote.append(retry);
    }

    ui.listNote.classList.toggle("is-plain", plain);
    ui.listNote.hidden = false;
}

const marks = {};
// Reset per load, so Refresh times the refresh rather than the whole session.
let loadStartedAt = performance.now();
let firstLoad = true;
const since = () => Math.round(performance.now() - loadStartedAt);

function renderLoadStat() {
    const version = api.runtime?.getManifest?.().version ?? "?";
    const total = marks.total ?? since();
    ui.loadStat.textContent = `${version} · ${total}ms`;
    ui.loadStat.classList.toggle("is-slow", total > 1000);
    ui.loadStat.title = [
        `State Mover ${version}`,
        `find tab       ${marks.tab ?? "-"}ms`,
        `saved keys     ${marks.selection ?? "-"}ms`,
        `cached list    ${marks.cache ?? "-"}ms`,
        `read the page  ${marks.page ?? "-"}ms`,
        `total          ${total}ms`,
        "",
        "Reading the page means running a snippet inside it, so a busy page is the usual reason this is slow.",
    ].join("\n");
}

function setBusy(busy) {
    ui.refresh.dataset.busy = String(busy);
    ui.refresh.textContent = busy ? "Refreshing…" : "Refresh";
}

function paintKeys() {
    renderCounts();
    renderList();
    renderSummary();
    renderImportNote();
}

function setListMessage(message) {
    paintedRows = null;
    ui.list.textContent = "";
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = message;
    ui.list.append(p);
}

// --- Last-seen key list, so reopening the popup paints before the page answers ---
// Session storage lives in memory: the list never reaches the disk and is gone
// when the browser closes.

async function readKeyCache() {
    const cacheKey = KEY_CACHE_PREFIX + state.origin;
    const stored = await storageGet("session", cacheKey);
    return stored[cacheKey] ?? null;
}

function storageWrite(area, method, arg) {
    // A failed write costs a remembered list or tick, never the current action.
    Promise.resolve(api.storage[area][method](arg)).catch(() => {});
}

function writeKeyCache(collected) {
    if (state.incognito) return;
    storageWrite("session", "set", {
        [KEY_CACHE_PREFIX + state.origin]: {
            local: collected.local.slice(0, KEY_CACHE_PER_ORIGIN),
            session: collected.session.slice(0, KEY_CACHE_PER_ORIGIN),
        },
    });
    evictOldCaches();
}

// The index is a list of origins, so pruning never has to load the lists.
async function evictOldCaches() {
    const stored = await storageGet("session", KEY_CACHE_INDEX);
    const index = (stored[KEY_CACHE_INDEX] ?? []).filter((o) => o !== state.origin);
    index.push(state.origin);

    const stale = index.splice(0, Math.max(0, index.length - KEY_CACHE_ORIGINS));
    if (stale.length) storageWrite("session", "remove", stale.map((o) => KEY_CACHE_PREFIX + o));
    storageWrite("session", "set", { [KEY_CACHE_INDEX]: index });
}

// 1.2.2 and 1.2.3 kept these lists on disk.
async function removeDiskCaches() {
    const stored = await storageGet("local", KEY_CACHE_INDEX);
    const index = stored[KEY_CACHE_INDEX];
    if (index) storageWrite("local", "remove", [KEY_CACHE_INDEX, ...index.map((o) => KEY_CACHE_PREFIX + o)]);
}

// --- Selection persistence, per origin ---

async function loadSelection() {
    // After the first read the popup itself is the source of truth.
    if (state.selectionLoaded || state.incognito) return;
    const stored = await storageGet("local", ORIGIN_SELECTIONS_KEY);
    const saved = stored[ORIGIN_SELECTIONS_KEY]?.[state.origin] ?? {};
    for (const area of AREAS) for (const name of saved[area] ?? []) state.selected[area].add(name);
    state.selectionLoaded = true;
}

// Saves run one at a time, so quick successive ticks cannot land out of order.
let saving = Promise.resolve();
function saveSelection() {
    if (state.incognito) return;
    saving = saving.then(writeSelection).catch(() => {});
}

async function writeSelection() {
    // No fallback here: writing back over a failed read would drop every other site.
    const stored = await withTimeout(api.storage.local.get(ORIGIN_SELECTIONS_KEY), TIMEOUT.storage, "local storage");
    const map = stored[ORIGIN_SELECTIONS_KEY] ?? {};
    const local = [...state.selected.local];
    const session = [...state.selected.session];
    if (local.length || session.length) map[state.origin] = { local, session };
    else delete map[state.origin];
    await api.storage.local.set({ [ORIGIN_SELECTIONS_KEY]: map });
}

// --- Rendering ---

function visibleKeys() {
    const needle = state.filter.toLowerCase();
    const all = state.keys[state.area];
    return needle ? all.filter((k) => k.name.toLowerCase().includes(needle)) : all;
}

// What the list currently shows, so a refresh that changes nothing keeps the
// scroll position and any expanded value.
let paintedRows = null;

function renderList() {
    const rows = visibleKeys();
    const signature = JSON.stringify([state.area, rows]);
    if (rows.length && signature === paintedRows) {
        const selected = state.selected[state.area];
        for (const row of ui.list.querySelectorAll(".key-row")) {
            row.querySelector("input").checked = selected.has(row.dataset.key);
        }
        return;
    }
    ui.list.textContent = "";

    if (!rows.length) {
        setListMessage(
            state.keys[state.area].length
                ? "No keys match that filter."
                : `No ${state.area}Storage keys on this page.`,
        );
        return;
    }

    const frag = document.createDocumentFragment();
    for (const { name, size } of rows.slice(0, MAX_ROWS)) {
        const row = document.createElement("div");
        row.className = "key-row";
        row.dataset.key = name;

        const head = document.createElement("div");
        head.className = "key-head";

        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = state.selected[state.area].has(name);
        box.id = `key-${state.area}-${name}`;
        box.dataset.role = "select";

        const label = document.createElement("label");
        label.className = "key-name";
        label.htmlFor = box.id;
        label.textContent = name;
        label.title = name;

        const sizeEl = document.createElement("span");
        sizeEl.className = "key-size";
        sizeEl.textContent = formatBytes(size);

        const peek = document.createElement("button");
        peek.type = "button";
        peek.className = "key-peek";
        peek.dataset.role = "peek";
        peek.textContent = "▶";
        peek.setAttribute("aria-expanded", "false");
        peek.setAttribute("aria-label", `Show value of ${name}`);

        head.append(box, label, sizeEl, peek);
        row.append(head);
        frag.append(row);
    }
    ui.list.append(frag);

    if (rows.length > MAX_ROWS) {
        const note = document.createElement("p");
        note.className = "empty";
        note.textContent = `Showing the first ${MAX_ROWS} of ${rows.length}. Filter to narrow the list.`;
        ui.list.append(note);
    }
    paintedRows = signature;
}

// One listener for the whole list rather than four per row, so re-rendering on
// every filter keystroke stays cheap.
ui.list.addEventListener("change", (e) => {
    const box = e.target;
    if (box.dataset?.role !== "select") return;
    const name = box.closest(".key-row")?.dataset.key;
    if (!name) return;
    const set = state.selected[state.area];
    if (box.checked) set.add(name);
    else set.delete(name);
    saveSelection();
    renderSummary();
});

ui.list.addEventListener("click", (e) => {
    const peek = e.target.closest?.("[data-role='peek']");
    if (!peek) return;
    const row = peek.closest(".key-row");
    if (row) togglePeek(row, peek, row.dataset.key);
});

async function togglePeek(row, peek, name) {
    const existing = row.querySelector(".key-value");
    if (existing) {
        existing.remove();
        peek.setAttribute("aria-expanded", "false");
        return;
    }

    const pre = document.createElement("pre");
    pre.className = "key-value";
    pre.textContent = "Loading…";
    row.append(pre);
    peek.setAttribute("aria-expanded", "true");

    try {
        const area = state.area;
        const args = area === "local" ? [[name], []] : [[], [name]];
        const values = await runInPage(pageReadValues, args, TIMEOUT.values, "reading a value");
        const text = prettify(values?.[area]?.[name] ?? "(not readable)");
        pre.textContent =
            text.length > MAX_PREVIEW
                ? `${text.slice(0, MAX_PREVIEW)}\n\n(preview cut here - exports include the whole value)`
                : text;
    } catch (e) {
        pre.textContent = e instanceof TimeoutError ? "(the page did not respond)" : "(could not read this key)";
    }
}

function prettify(raw) {
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return JSON.stringify(parsed, null, 2);
    } catch {
        /* not JSON - show as stored */
    }
    return raw;
}

function selectedBytes() {
    let count = 0;
    let bytes = 0;
    for (const area of AREAS) {
        for (const { name, size } of state.keys[area]) {
            if (state.selected[area].has(name)) {
                count++;
                bytes += size;
            }
        }
    }
    return { count, bytes };
}

function renderSummary() {
    const { count, bytes } = selectedBytes();
    ui.summary.textContent = count
        ? `${count} key${count === 1 ? "" : "s"} selected · ${formatBytes(bytes)}`
        : state.incognito
          ? "Private window: ticks are not saved."
          : "Your ticks are saved on this device only.";
    ui.copy.disabled = count === 0;
    ui.download.disabled = count === 0;
    // Playwright's format has no place for sessionStorage.
    ui.playwright.disabled = !state.keys.local.some(({ name }) => state.selected.local.has(name));
}

function renderCounts() {
    ui.countLocal.textContent = String(state.keys.local.length);
    ui.countSession.textContent = String(state.keys.session.length);
}

function setArea(area) {
    state.area = area;
    const isLocal = area === "local";
    ui.tabLocal.classList.toggle("is-active", isLocal);
    ui.tabSession.classList.toggle("is-active", !isLocal);
    ui.tabLocal.setAttribute("aria-selected", String(isLocal));
    ui.tabSession.setAttribute("aria-selected", String(!isLocal));
    renderList();
}

// --- Export / import ---

function readSelected() {
    return runInPage(
        pageReadValues,
        [[...state.selected.local], [...state.selected.session]],
        TIMEOUT.values,
        "reading the selected keys",
    );
}

async function buildSnapshot() {
    const values = await readSelected();
    return JSON.stringify({
        [MAGIC_KEY]: true,
        version: PAYLOAD_VERSION,
        origin: state.origin,
        exportedAt: new Date().toISOString(),
        local: values?.local ?? {},
        session: values?.session ?? {},
    });
}

async function copySnapshot() {
    ui.copy.disabled = true;
    try {
        // The write has to start inside the click, before the page has answered,
        // or a slow page outlasts the permission the click gives.
        const blob = buildSnapshot().then((json) => new Blob([json], { type: "text/plain" }));
        const [{ size }] = await Promise.all([
            blob,
            navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]),
        ]);
        toast(`Copied ${formatBytes(size)} to the clipboard.`);
    } catch (e) {
        toast(`Export failed. ${e.message}`, true);
    } finally {
        renderSummary();
    }
}

function saveFile(json, suffix) {
    const host = state.origin.replace(/^https?:\/\//, "").replace(/[^a-z0-9.-]/gi, "-");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `state-mover-${host}-${stamp}${suffix}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function downloadSnapshot() {
    ui.download.disabled = true;
    try {
        saveFile(await buildSnapshot(), "");
        toast("Snapshot downloaded.");
    } catch (e) {
        toast(`Download failed. ${e.message}`, true);
    } finally {
        renderSummary();
    }
}

// https://playwright.dev/docs/api/class-browsercontext#browser-context-storage-state
async function downloadPlaywright() {
    ui.playwright.disabled = true;
    try {
        const values = await readSelected();
        const localStorage = Object.entries(values?.local ?? {}).map(([name, value]) => ({ name, value }));
        const file = { cookies: [], origins: [{ origin: state.origin, localStorage }] };
        saveFile(JSON.stringify(file, null, 2), "-playwright");
        toast(
            state.selected.session.size
                ? "Downloaded. Playwright files hold localStorage only, so sessionStorage keys were left out."
                : "Playwright storage state downloaded.",
        );
    } catch (e) {
        toast(`Download failed. ${e.message}`, true);
    } finally {
        renderSummary();
    }
}

function parseSnapshot(text) {
    let payload;
    try {
        payload = JSON.parse(text);
    } catch {
        throw new Error("That is not valid JSON.");
    }
    if (!payload || typeof payload !== "object") throw new Error("That snapshot is not an object.");

    if (Array.isArray(payload.origins)) return parsePlaywright(payload.origins);

    const local = {};
    const session = {};
    // v1 snapshots stored localStorage values in a flat `data` field.
    Object.assign(local, pickStrings(payload.data), pickStrings(payload.local));
    Object.assign(session, pickStrings(payload.session));

    if (!payload[MAGIC_KEY] && !Object.keys(local).length && !Object.keys(session).length) {
        throw new Error("No State Mover data found in that snapshot.");
    }
    return { local, session, origin: typeof payload.origin === "string" ? payload.origin : "" };
}

function parsePlaywright(origins) {
    // A file can cover several sites. Mixing their keys together is never right.
    const match = origins.find((o) => o?.origin === state.origin) ?? (origins.length === 1 ? origins[0] : null);
    if (!match) {
        throw new Error(
            origins.length
                ? `That file covers ${origins.length} sites, and this page is not one of them.`
                : "That file has no localStorage in it. State Mover does not import cookies.",
        );
    }
    const entries = Array.isArray(match.localStorage) ? match.localStorage : [];
    const local = pickStrings(Object.fromEntries(entries.map((e) => [e?.name, e?.value])));
    return { local, session: {}, origin: String(match.origin ?? "") };
}

// Says what Apply is about to do, before it does it.
function renderImportNote() {
    const text = ui.importData.value.trim();
    ui.importNote.hidden = !text;
    if (!text) return;

    let message;
    let isError = false;
    try {
        const incoming = parseSnapshot(text);
        const total = Object.keys(incoming.local).length + Object.keys(incoming.session).length;
        const replaced = AREAS.reduce(
            (n, area) => n + state.keys[area].filter(({ name }) => Object.hasOwn(incoming[area], name)).length,
            0,
        );
        const from = incoming.origin ? `, from ${incoming.origin.replace(/^https?:\/\//, "")}` : "";
        message = `${total} key${total === 1 ? "" : "s"}, ${replaced || "none"} replacing existing${from}`;
    } catch (e) {
        message = e.message;
        isError = true;
    }
    ui.importNote.textContent = message;
    ui.importNote.title = message;
    ui.importNote.classList.toggle("is-error", isError);
}

function pickStrings(obj) {
    if (!obj || typeof obj !== "object") return {};
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => typeof v === "string"));
}

async function applySnapshot() {
    const text = ui.importData.value.trim();
    if (!text) {
        toast("Paste a snapshot first.", true);
        return;
    }

    ui.importBtn.disabled = true;
    try {
        const { local, session } = parseSnapshot(text);
        const result = await runInPage(
            pageWriteValues,
            [Object.entries(local), Object.entries(session)],
            TIMEOUT.write,
            "writing the snapshot",
        );
        if (result?.error) throw new Error(result.error);

        const written = (result?.local ?? 0) + (result?.session ?? 0);
        if (ui.reload.checked) {
            await api.tabs.reload(state.tabId);
            toast(`Applied ${written} key${written === 1 ? "" : "s"}. Reloading…`);
            setTimeout(() => window.close(), 700);
        } else {
            toast(`Applied ${written} key${written === 1 ? "" : "s"}. Reload the page to see them.`);
            await refreshKeys();
        }
    } catch (e) {
        toast(
            e instanceof TimeoutError
                ? "The page did not respond in time. The snapshot may still apply once it does, so check before trying again."
                : e.message,
            true,
        );
    } finally {
        ui.importBtn.disabled = false;
    }
}

// --- Boot ---

async function refreshKeys() {
    const generation = ++state.generation;
    const injectedAt = performance.now();
    const collected = await runInPage(pageCollectKeys, [], TIMEOUT.collect, "listing keys");
    marks.page = Math.round(performance.now() - injectedAt);
    if (generation !== state.generation) return; // superseded by a newer read
    if (!collected) throw new Error("The page returned nothing.");

    state.keys.local = collected.local;
    state.keys.session = collected.session;
    state.liveLoaded = true;
    writeKeyCache(collected);
    paintKeys();
}

// Chromium unloads background tabs when memory is tight, which is exactly when
// a lot of tabs are open. An unloaded tab has no renderer to inject into.
function tabIsUnloaded(tab) {
    return tab.discarded === true || tab.status === "unloaded";
}

function failureMessage(error) {
    if (error instanceof TimeoutError) {
        return "This page is not responding. It may be busy or still loading. Try again in a moment, or reload the tab.";
    }
    const detail = String(error?.message ?? error);
    if (/cannot be scripted|cannot access|Missing host permission|Extension manifest/i.test(detail)) {
        return "This page does not allow extensions to read it.";
    }
    if (/No tab with id|no longer exists|Frame with ID/i.test(detail)) {
        return "That tab is gone. Open the popup again on a live tab.";
    }
    return `Could not read this page's storage. ${detail}`;
}

async function loadPage() {
    if (!firstLoad) {
        loadStartedAt = performance.now();
        marks.tab = 0;
    }
    firstLoad = false;

    clearFatal();
    setNote(null);
    setBusy(true);

    // Injecting into the page is the slow step by a wide margin, so start it
    // before touching storage rather than after.
    const live = refreshKeys();
    live.catch(() => {});

    const cache = state.liveLoaded ? null : readKeyCache();
    await loadSelection();
    marks.selection = since();

    if (!state.liveLoaded) {
        const cached = await cache;
        marks.cache = since();
        if (state.liveLoaded) {
            // the page answered while storage was being read
        } else if (cached) {
            state.keys.local = cached.local ?? [];
            state.keys.session = cached.session ?? [];
            paintKeys();
            setNote("Showing the list from last time while the page responds.", true);
        } else {
            setListMessage("Reading this page’s storage…");
        }
    }

    try {
        await live;
        setNote(null);
    } catch (e) {
        const haveSomething = state.keys.local.length > 0 || state.keys.session.length > 0;
        if (haveSomething) setNote(failureMessage(e));
        else fatal(failureMessage(e), { label: "Try again", run: loadPage });
    } finally {
        marks.total = since();
        setBusy(false);
        renderLoadStat();
        if (!ui.workspace.hidden) paintKeys();
    }
}

async function init() {
    ui.copy.disabled = true;
    ui.download.disabled = true;
    ui.playwright.disabled = true;

    let tab;
    try {
        [tab] = await withTimeout(
            api.tabs.query({ active: true, currentWindow: true }),
            TIMEOUT.storage,
            "finding the active tab",
        );
    } catch {
        fatal("Could not read the active tab.", { label: "Try again", run: init });
        return;
    }

    if (!tab?.id) {
        fatal("No active tab to read.");
        return;
    }
    state.tabId = tab.id;
    state.incognito = tab.incognito === true;
    marks.tab = since();

    if (!tab.url || BLOCKED_URL.test(tab.url)) {
        ui.origin.textContent = "unavailable";
        fatal("State Mover can only read http and https pages. Browser-internal pages, add-on stores and local files are off limits to every extension.");
        return;
    }

    try {
        state.origin = new URL(tab.url).origin;
    } catch {
        state.origin = tab.url;
    }
    ui.origin.textContent = state.origin.replace(/^https?:\/\//, "");
    ui.origin.title = state.origin;

    if (tabIsUnloaded(tab)) {
        fatal("The browser unloaded this tab to free memory, so there is nothing to read yet. Reload it and State Mover will pick it up.", {
            label: "Reload the tab",
            run: async () => {
                await api.tabs.reload(state.tabId);
                // Give the renderer a moment to come back before reading it.
                await new Promise((r) => setTimeout(r, 600));
                await init();
            },
        });
        return;
    }

    await loadPage();
    removeDiskCaches();
}

ui.tabLocal.addEventListener("click", () => setArea("local"));
ui.tabSession.addEventListener("click", () => setArea("session"));

let filterTimer;
ui.filter.addEventListener("input", () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
        state.filter = ui.filter.value.trim();
        renderList();
    }, 120);
});

ui.selectAll.addEventListener("click", () => {
    for (const { name } of visibleKeys()) state.selected[state.area].add(name);
    saveSelection();
    renderList();
    renderSummary();
});

ui.selectNone.addEventListener("click", () => {
    for (const { name } of visibleKeys()) state.selected[state.area].delete(name);
    // Without a filter, also drop ticks for keys the page no longer has.
    if (!state.filter) state.selected[state.area].clear();
    saveSelection();
    renderList();
    renderSummary();
});

ui.refresh.addEventListener("click", () => {
    // An expanded value may have changed, so an explicit refresh redraws.
    paintedRows = null;
    loadPage();
});
ui.copy.addEventListener("click", copySnapshot);
ui.download.addEventListener("click", downloadSnapshot);
ui.playwright.addEventListener("click", downloadPlaywright);
ui.importData.addEventListener("input", renderImportNote);
ui.importBtn.addEventListener("click", applySnapshot);
ui.loadFile.addEventListener("click", () => ui.fileInput.click());

ui.fileInput.addEventListener("change", async () => {
    const file = ui.fileInput.files?.[0];
    if (!file) return;
    try {
        ui.importData.value = await file.text();
        renderImportNote();
        toast(`Loaded ${file.name}.`);
    } catch {
        toast("Could not read that file.", true);
    } finally {
        ui.fileInput.value = "";
    }
});

// Nothing below should ever leave the popup blank.
window.addEventListener("unhandledrejection", (e) => {
    console.error("State Mover", e.reason);
    toast(failureMessage(e.reason), true);
});

init().catch((e) => fatal(failureMessage(e), { label: "Try again", run: init }));
