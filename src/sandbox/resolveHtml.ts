/**
 * Rewrite relative asset references in the given HTML so they point at
 * raw.githubusercontent.com, and inject a <base> tag as a catch-all.
 *
 * This runs inside the sandbox page (chrome-extension origin) rather than the
 * content script: the sandbox CSP has no `base-uri` restriction, so injecting
 * a cross-origin <base> here does not trip github.com's `base-uri 'self'`.
 */
export function resolveHtml(
  html: string,
  base: string,
  htmlBase: string,
  cssContents: Record<string, string> = {}
): string {
  const doc = new DOMParser().parseFromString(html, "text/html");

  injectBase(doc, base);
  injectUrlShim(doc, base);
  injectFetchProxy(doc, base);
  rewriteAttribute(doc, "link[href]", "href", base);
  rewriteAttribute(doc, "script[src]", "src", base);
  rewriteAttribute(doc, "img[src]", "src", base);
  rewriteAttribute(doc, "source[src]", "src", base);
  rewriteAnchors(doc, htmlBase);
  inlineStylesheets(doc, base, cssContents);
  injectFragmentScroller(doc);
  injectHeightReporter(doc);

  return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
}

/**
 * The repo + ref root of `base`, e.g. `https://raw.githubusercontent.com/o/r/ref/`.
 * Runtime requests within this prefix are proxied through the content script so
 * private-repo assets load with the user's session. Returns null if `base` is
 * not a raw.githubusercontent.com URL with at least owner/repo/ref segments.
 */
function rawScopeFromBase(base: string): string | null {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.hostname !== "raw.githubusercontent.com") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 3) return null;
  return `${url.origin}/${parts.slice(0, 3).join("/")}/`;
}

/**
 * Inject a shim that intercepts the previewed page's `fetch` / `XMLHttpRequest`
 * for its own repo's raw assets (e.g. a Swagger UI page fetching its OpenAPI
 * document) and proxies them up to the content script, which can read them with
 * the user's GitHub session. This is what makes private-repo assets load; the
 * sandboxed iframe itself has no GitHub access. Out-of-scope requests fall
 * through to the native implementation untouched.
 */
function injectFetchProxy(doc: Document, base: string): void {
  const scope = rawScopeFromBase(base);
  if (!scope) return;
  const head = doc.head;
  if (!head) return;
  const script = doc.createElement("script");
  script.textContent = fetchProxySource(scope);
  head.insertBefore(script, head.firstChild);
}

/**
 * Rewrite relative `url(...)` references in a stylesheet to absolute URLs against
 * the stylesheet's own location. When CSS moves from a `<link>` into an inline
 * `<style>`, its relative `url()`s would otherwise resolve against the document
 * base (the HTML file's directory) instead of the CSS file's directory.
 *
 * NOTE: the runtime fallback script below contains an `absolutizeUrls` copy of
 * this same logic (it runs as injected JS, so it cannot import this function).
 * Keep the two in sync; both paths are covered by the verification harness.
 */
function absolutizeCssUrls(css: string, baseUrl: string): string {
  return css.replace(
    /url\(\s*(['"]?)([^'")]+)\1\s*\)/g,
    (m, quote: string, raw: string) => {
      const t = raw.trim();
      if (t === "" || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(t)) return m;
      try {
        return `url(${quote}${new URL(t, baseUrl).href}${quote})`;
      } catch {
        return m;
      }
    }
  );
}

/**
 * Turn the page's same-repo relative stylesheets into inline `<style>`. A
 * relative `<link rel="stylesheet">` resolves to a raw.githubusercontent.com URL,
 * but raw serves CSS as `text/plain` with `X-Content-Type-Options: nosniff`, so
 * the browser refuses to apply it as a stylesheet and the page renders unstyled.
 *
 * For each in-scope stylesheet `href` is removed (so the serialized srcdoc never
 * triggers a doomed native load) and the CSS is inlined as `<style>`:
 *  - If the content script prefetched it (`cssContents[absUrl]`), it is inlined
 *    synchronously here, so the very first paint of the preview is already
 *    styled — no flash of unstyled content.
 *  - Otherwise its absolute URL is stashed on `data-ghp-href` and an injected
 *    script re-fetches it through the fetch proxy at runtime as a fallback.
 *
 * Relative `url(...)` references are absolutized against the stylesheet's own
 * location in both paths. Out-of-scope stylesheets (e.g. a CDN) keep their
 * `href` and load natively.
 */
function inlineStylesheets(
  doc: Document,
  base: string,
  cssContents: Record<string, string>
): void {
  const scope = rawScopeFromBase(base);
  if (!scope) return;

  let needsFallback = false;
  for (const link of Array.from(
    doc.querySelectorAll('link[rel~="stylesheet"][href]')
  )) {
    const href = link.getAttribute("href");
    if (!href) continue;
    let abs: string;
    try {
      abs = new URL(href, base).href;
    } catch {
      continue;
    }
    if (!abs.startsWith(scope)) continue; // leave CDN / out-of-scope native

    link.removeAttribute("href"); // stop the browser's doomed native load

    const prefetched = cssContents[abs];
    if (typeof prefetched === "string") {
      const style = doc.createElement("style");
      const media = link.getAttribute("media");
      if (media) style.setAttribute("media", media);
      style.textContent = absolutizeCssUrls(prefetched, abs);
      link.parentNode?.replaceChild(style, link);
    } else {
      link.setAttribute("data-ghp-href", abs);
      needsFallback = true;
    }
  }
  if (!needsFallback) return;

  const head = doc.head;
  if (!head) return;
  const script = doc.createElement("script");
  script.textContent = `(function () {
  function absolutizeUrls(css, baseUrl) {
    return css.replace(/url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/g, function (m, q, u) {
      var t = u.trim();
      if (t === "" || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#)/i.test(t)) return m;
      try { return "url(" + q + new URL(t, baseUrl).href + q + ")"; }
      catch (e) { return m; }
    });
  }
  function inline(link) {
    var href = link.getAttribute("data-ghp-href");
    if (!href) return;
    fetch(href).then(function (r) {
      if (!r.ok) throw new Error("status " + r.status);
      return r.text();
    }).then(function (css) {
      var style = document.createElement("style");
      if (link.media) style.media = link.media;
      style.textContent = absolutizeUrls(css, href);
      if (link.parentNode) link.parentNode.replaceChild(style, link);
    }).catch(function () {});
  }
  function run() {
    var links = document.querySelectorAll("link[data-ghp-href]");
    for (var i = 0; i < links.length; i++) inline(links[i]);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run);
  } else {
    run();
  }
})();`;
  // Runs after the fetch proxy (inserted at head start) so its proxied fetch is
  // already in place; appended so it sees the document's <link> elements.
  head.appendChild(script);
}

/**
 * Inject a delegated click handler that scrolls to in-page fragment targets
 * (`<a href="#id">`) instead of navigating. The injected `<base>` points at
 * raw.githubusercontent.com, so a bare fragment link would otherwise resolve to
 * a cross-document raw URL and navigate away from the preview. Handling the
 * click directly keeps fragment links (tables of contents, "back to top", etc.)
 * working regardless of the base.
 */
function injectFragmentScroller(doc: Document): void {
  const script = doc.createElement("script");
  script.textContent = `(function () {
  document.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey ||
        e.shiftKey || e.altKey) return;
    var node = e.target;
    var a = node && node.closest ? node.closest("a[href]") : null;
    if (!a) return;
    var href = a.getAttribute("href");
    if (!href || href.charAt(0) !== "#") return;
    e.preventDefault();
    var raw = href.slice(1);
    if (raw === "") { window.scrollTo(0, 0); return; }
    // Match the browser's own fragment lookup order: the literal fragment
    // first, then its percent-decoded form. Guard the decode so a malformed
    // escape (e.g. "#50%off") does not throw and silently swallow the click.
    var ids = [raw];
    try {
      var decoded = decodeURIComponent(raw);
      if (decoded !== raw) ids.push(decoded);
    } catch (_) {}
    var target = null;
    for (var i = 0; i < ids.length && !target; i++) {
      target = document.getElementById(ids[i]);
      if (!target) {
        var named = document.getElementsByName(ids[i]);
        target = named && named.length ? named[0] : null;
      }
    }
    if (target) target.scrollIntoView();
  });
})();`;
  (doc.body ?? doc.documentElement).appendChild(script);
}

// Posts the rendered document height up to the sandbox page so the overlay
// iframe can grow to fit its content instead of clipping it at a fixed height.
// Runs inside the opaque-origin sandboxed iframe, so the sandbox page cannot
// measure the height directly and relies on this self-contained reporter.
//
// The trap here is a feedback loop. The overlay iframe is resized to the height
// we report, which resizes this iframe, which changes its viewport. Pages that
// fill the viewport (`height: 100%` / `min-height: 100vh`) AND have padding on
// the filling box under the default `content-box` sizing then measure taller
// than the viewport by that padding: the content box is forced to the full
// viewport height and the padding is added on top. Reporting that grows the
// overlay, which grows the viewport, which grows the measurement again — an
// unbounded loop that leaves a huge empty scroll area below the content
// (reproduced with `body { min-height: 100vh; padding: 40px }`).
//
// The fix is to break the loop at its trigger: a height-only change of this
// iframe is almost always just the overlay adopting the height we asked for, so
// re-measuring then is what feeds back. We therefore re-measure only when the
// content height can genuinely change for a reason other than our own resize:
// a width change (reflow), a DOM mutation (e.g. Swagger UI rendering), or a
// sub-resource/font load. Pure height changes are ignored, so the loop cannot
// iterate while real content growth is still tracked.
const HEIGHT_REPORTER = `(function(){
  var lastHeight = -1, lastWidth = -1, scheduled = false;
  function measure(){
    scheduled = false;
    var body = document.body;
    var h = Math.max(
      document.documentElement.scrollHeight,
      body ? body.scrollHeight : 0
    );
    if (h === lastHeight) return;
    lastHeight = h;
    parent.postMessage({source:"github-html-preview",type:"content-height",height:h},"*");
  }
  function schedule(){
    if (scheduled) return;
    scheduled = true;
    (window.requestAnimationFrame || window.setTimeout)(measure);
  }
  function onResize(){
    var w = document.documentElement.clientWidth;
    if (w === lastWidth) return;
    lastWidth = w;
    schedule();
  }
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(onResize).observe(document.documentElement);
  }
  window.addEventListener("resize", onResize);
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(schedule).observe(document.documentElement, {
      subtree: true, childList: true, attributes: true, characterData: true
    });
  }
  // Capture phase catches load events from images / sub-resources (which do not
  // bubble) as well as the window load.
  window.addEventListener("load", schedule, true);
  try {
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
  } catch (e) {}
  lastWidth = document.documentElement.clientWidth;
  schedule();
})();`;

function injectHeightReporter(doc: Document): void {
  const script = doc.createElement("script");
  script.textContent = HEIGHT_REPORTER;
  (doc.body ?? doc.documentElement).appendChild(script);
}

// The preview runs inside a srcdoc iframe sandboxed without `allow-same-origin`,
// so the page's `window.location.href` is `about:srcdoc` — a "cannot-be-a-base"
// URL. Page scripts that resolve relative paths against `location` (e.g. Swagger
// UI resolving its spec URL) call `new URL(rel, location.href)`, which throws
// "Failed to construct 'URL': Invalid URL" and aborts the page, leaving a blank
// preview. The `<base>` tag only fixes declarative resource loading, not runtime
// URL construction. This shim retries failing `URL` constructions against the
// real base, so it only changes behavior for calls that would otherwise throw.
function injectUrlShim(doc: Document, base: string): void {
  const head = doc.head;
  if (!head) return;
  const script = doc.createElement("script");
  script.textContent = `(function () {
  var BASE = ${JSON.stringify(base)};
  var Native = window.URL;
  if (!Native) return;
  function Patched(url, base) {
    if (arguments.length >= 2) {
      try { return new Native(url, base); }
      catch (e) { try { return new Native(url, BASE); } catch (_) { throw e; } }
    }
    try { return new Native(url); }
    catch (e) { try { return new Native(url, BASE); } catch (_) { throw e; } }
  }
  Patched.prototype = Native.prototype;
  ["createObjectURL", "revokeObjectURL", "canParse", "parse"].forEach(function (m) {
    if (typeof Native[m] === "function") {
      Patched[m] = function () { return Native[m].apply(Native, arguments); };
    }
  });
  try { window.URL = Patched; } catch (_) {}
})();`;
  head.insertBefore(script, head.firstChild);
}

function injectBase(doc: Document, base: string): void {
  let head = doc.head;
  if (!head) {
    head = doc.createElement("head");
    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
  }
  const baseEl = doc.createElement("base");
  baseEl.setAttribute("href", base);
  head.insertBefore(baseEl, head.firstChild);
}

function rewriteAttribute(
  doc: Document,
  selector: string,
  attr: string,
  base: string
): void {
  for (const el of Array.from(doc.querySelectorAll(selector))) {
    const value = el.getAttribute(attr);
    if (!value || !isRelative(value)) continue;
    try {
      el.setAttribute(attr, new URL(value, base).href);
    } catch {
      // Leave the original value if it cannot be resolved.
    }
  }
}

/**
 * Rewrite relative `<a>` / `<area>` links to absolute github.com blob URLs and
 * make them open in a new tab.
 *
 * Without this, the injected `<base>` (which points at raw.githubusercontent.com
 * so subresources resolve) also governs link navigation, so a relative link like
 * `../other.html` resolves to a raw plain-text URL and clicking it breaks the
 * preview. Resolving against the blob base instead lands the user on the linked
 * file's GitHub page (where it can be previewed again). `target="_blank"` (with
 * the iframe's `allow-popups-to-escape-sandbox`) opens it as a normal tab rather
 * than navigating the opaque-origin sandbox to it. Pure-fragment links (`#id`)
 * are left to `injectFragmentScroller`.
 */
function rewriteAnchors(doc: Document, htmlBase: string): void {
  for (const el of Array.from(doc.querySelectorAll("a[href], area[href]"))) {
    const value = el.getAttribute("href");
    if (!value || !isRelative(value)) continue;
    try {
      el.setAttribute("href", new URL(value, htmlBase).href);
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    } catch {
      // Leave the original value if it cannot be resolved.
    }
  }
}

function isRelative(value: string): boolean {
  const v = value.trim();
  if (v === "") return false;
  // Absolute URLs, protocol-relative, data/blob/anchors stay untouched.
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return false; // has a scheme
  if (v.startsWith("//")) return false;
  if (v.startsWith("#")) return false;
  return true;
}

// Source of the fetch/XHR proxy shim. It runs in the sandboxed srcdoc iframe
// (opaque origin, no GitHub access) and bridges in-scope raw requests up to the
// content script via postMessage, which fetches them with the user's session.
function fetchProxySource(scope: string): string {
  return `(function () {
  var SCOPE = ${JSON.stringify(scope)};
  var pending = Object.create(null);
  var seq = 0;

  function resolveUrl(input) {
    try {
      if (typeof input === "string") return new URL(input, document.baseURI).href;
      if (input instanceof URL) return input.href;
      if (input && typeof input.url === "string") return new URL(input.url, document.baseURI).href;
    } catch (e) {}
    return null;
  }

  function inScope(url) {
    return typeof url === "string" && url.indexOf(SCOPE) === 0;
  }

  function requestResource(url) {
    return new Promise(function (resolve, reject) {
      var id = "ghp-" + (++seq) + "-" + Date.now();
      pending[id] = { resolve: resolve, reject: reject };
      window.parent.postMessage(
        { source: "github-html-preview", type: "resource-request", id: id, url: url },
        "*"
      );
    });
  }

  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.source !== "github-html-preview" || data.type !== "resource-response") return;
    var entry = pending[data.id];
    if (!entry) return;
    delete pending[data.id];
    if (data.error) entry.reject(new Error(data.error));
    else entry.resolve(data);
  });

  var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      var url = resolveUrl(input);
      if (inScope(url)) {
        return requestResource(url).then(function (d) {
          var headers = {};
          if (d.contentType) headers["content-type"] = d.contentType;
          var nullBody =
            d.status === 101 || d.status === 103 || d.status === 204 ||
            d.status === 205 || d.status === 304;
          return new Response(d.ok && !nullBody ? d.body : null, {
            status: d.status,
            statusText: d.statusText || "",
            headers: headers
          });
        });
      }
      return nativeFetch(input, init);
    };
  }

  var NativeXHR = window.XMLHttpRequest;
  if (NativeXHR) {
    var nativeOpen = NativeXHR.prototype.open;
    var nativeSend = NativeXHR.prototype.send;
    var nativeSetHeader = NativeXHR.prototype.setRequestHeader;
    NativeXHR.prototype.open = function (method, url) {
      this.__ghpUrl = resolveUrl(url);
      this.__ghpProxy = inScope(this.__ghpUrl);
      if (this.__ghpProxy) return;
      return nativeOpen.apply(this, arguments);
    };
    NativeXHR.prototype.setRequestHeader = function () {
      if (this.__ghpProxy) return;
      return nativeSetHeader.apply(this, arguments);
    };
    NativeXHR.prototype.send = function () {
      var xhr = this;
      if (!xhr.__ghpProxy) return nativeSend.apply(this, arguments);
      requestResource(xhr.__ghpUrl).then(
        function (d) { finishXhr(xhr, d, null); },
        function (err) { finishXhr(xhr, null, err); }
      );
    };
  }

  function define(obj, name, value) {
    try {
      Object.defineProperty(obj, name, { configurable: true, get: function () { return value; } });
    } catch (e) {}
  }

  function finishXhr(xhr, d, err) {
    var text = "";
    if (d && d.body) {
      try { text = new TextDecoder().decode(new Uint8Array(d.body)); } catch (e) {}
    }
    var contentType = d && d.contentType ? d.contentType : "";
    define(xhr, "readyState", 4);
    define(xhr, "status", err ? 0 : d.status);
    define(xhr, "statusText", err ? "" : (d.statusText || ""));
    define(xhr, "responseText", text);
    define(xhr, "responseURL", xhr.__ghpUrl);
    define(xhr, "response", xhrResponse(xhr, text, d));
    xhr.getResponseHeader = function (name) {
      return String(name).toLowerCase() === "content-type" && contentType ? contentType : null;
    };
    xhr.getAllResponseHeaders = function () {
      return contentType ? "content-type: " + contentType + "\\r\\n" : "";
    };
    dispatch(xhr, "readystatechange");
    dispatch(xhr, err ? "error" : "load");
    dispatch(xhr, "loadend");
  }

  function xhrResponse(xhr, text, d) {
    var type = xhr.responseType;
    if (type === "json") { try { return JSON.parse(text); } catch (e) { return null; } }
    if (type === "arraybuffer") return d && d.body ? d.body : new ArrayBuffer(0);
    if (type === "blob") return new Blob([d && d.body ? d.body : ""], { type: d && d.contentType ? d.contentType : "" });
    return text;
  }

  function dispatch(xhr, type) {
    try { xhr.dispatchEvent(new Event(type)); } catch (e) {}
  }
})();`;
}
