import {
  authenticatedRawUrl,
  blobBaseUrl,
  type BlobLocation,
} from "./resolvePaths";
import { t } from "../i18n";

const SANDBOX_URL = chrome.runtime.getURL("src/sandbox/index.html");

const OVERLAY_ID = "ghp-preview-overlay";

// Cap how long the render waits on stylesheet prefetch. Since render is gated on
// the prefetch (to style the first paint), a slow/hung stylesheet must not stall
// the whole preview: on timeout we render without it, and resolveHtml's runtime
// fallback fetches it inside the iframe instead (a brief flash for that sheet
// only, rather than a blank preview).
const PREFETCH_TIMEOUT_MS = 3000;

let overlay: HTMLIFrameElement | null = null;
// Wraps the overlay iframe so the loading indicator can be layered over it.
let container: HTMLElement | null = null;
// Safety timer that hides the loading indicator even if no content-height
// message ever arrives (e.g. a page whose script never lets it report height).
let revealTimer: ReturnType<typeof setTimeout> | null = null;
let pending: { html: string; base: string; htmlBase: string } | null = null;
// Same-repo stylesheet contents, fetched before render so the previewed HTML
// can be styled on first paint (no flash of unstyled content). Keyed by the
// absolute raw.githubusercontent.com URL, matching resolveHtml's data-ghp-href.
let pendingCss: Promise<Record<string, string>> | null = null;
let currentLocation: BlobLocation | null = null;
let hiddenElements: { el: HTMLElement; previousDisplay: string }[] = [];
let messageListener: ((event: MessageEvent) => void) | null = null;

// Reveal the preview at most this long after showing it, even if no rendered
// content height has been reported yet, so the loading indicator can never get
// stuck on screen.
const REVEAL_FALLBACK_MS = 10000;

// GitHub's React blob view layers a transparent textarea over the highlighted
// code so the source can be selected and copied. It is not a descendant of the
// code container, so hiding only the code leaves this textarea on top of the
// preview iframe, where it swallows clicks and hijacks text selection onto the
// hidden source. React mounts it outside the code container's parent (next to
// the line-menu/copilot positioners), so it must be located document-wide
// rather than scoped to the code container, and hidden alongside the code.
// The cursor container is a separate sibling of both the code container and the
// selection textarea (not an ancestor of either). It is sized to the full
// original source height and keeps `pointer-events`, so on top of the preview a
// bare child div of it is the topmost element at the preview's coordinates and
// swallows clicks, while below the (typically shorter) preview it reserves the
// original line count's height and leaves a tall blank scroll area. Hiding the
// textarea alone does not touch it, so it must be hidden as its own target.
const SELECTION_OVERLAY_SELECTORS = [
  "#read-only-cursor-text-area",
  "textarea.react-blob-textarea",
  '[class*="cursorContainer"]',
];

function hideElement(el: HTMLElement): void {
  hiddenElements.push({ el, previousDisplay: el.style.display });
  el.style.display = "none";
}

function findSelectionOverlays(): HTMLElement[] {
  const found = new Set<HTMLElement>();
  for (const selector of SELECTION_OVERLAY_SELECTORS) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      found.add(el);
    }
  }
  return [...found];
}

/**
 * Replace the raw source view with the sandbox iframe and hand it the raw HTML
 * plus the base URL. The sandbox rewrites and renders the HTML under its own
 * permissive CSP, so no rewriting happens in github.com's CSP context.
 */
export function showPreview(
  anchor: HTMLElement,
  html: string,
  base: string,
  loc: BlobLocation
): void {
  hidePreview();
  pending = { html, base, htmlBase: blobBaseUrl(loc) };
  currentLocation = loc;
  // Kick off stylesheet prefetch immediately, in parallel with the sandbox
  // iframe loading, so it is usually ready by the time we post "render".
  pendingCss = prefetchStylesheets(html, base, loc);

  overlay = document.createElement("iframe");
  overlay.id = OVERLAY_ID;
  overlay.src = SANDBOX_URL;

  messageListener = (event: MessageEvent) => {
    if (event.source !== overlay?.contentWindow) return;
    const data = event.data;
    if (typeof data !== "object" || data === null) return;
    if (data.source !== "github-html-preview") return;

    if (data.type === "ready" && pending !== null) {
      const p = pending;
      const target = overlay?.contentWindow;
      (pendingCss ?? Promise.resolve({})).then((cssContents) => {
        // Bail if the preview was torn down while the prefetch was in flight.
        if (overlay?.contentWindow !== target || target == null) return;
        target.postMessage(
          {
            source: "github-html-preview",
            type: "render",
            html: p.html,
            base: p.base,
            htmlBase: p.htmlBase,
            cssContents,
          },
          "*"
        );
      });
    }

    if (data.type === "resource-request") {
      handleResourceRequest(data.id, data.url);
    }

    // Grow the overlay to fit the rendered content so long pages are not
    // clipped at the default viewport-based height. The first content height is
    // also our signal that the preview has rendered, so drop the loading
    // indicator then (the CSS is already inlined, so the content is styled).
    if (
      data.type === "content-height" &&
      typeof data.height === "number" &&
      overlay !== null
    ) {
      // The first height report doubles as the "rendered" signal, so reveal
      // even when the height is 0 (a near-empty page) to avoid leaving the
      // spinner up until the fallback timer. Only resize on a positive height.
      revealPreview();
      if (data.height > 0) {
        overlay.style.height = `${data.height}px`;
      }
    }
  };
  window.addEventListener("message", messageListener);

  // Hide the original source view instead of overlaying it, so the raw code
  // never shows through below the preview, and hide the transparent selection
  // textarea layered on top of it so clicks and selection reach the preview.
  hideElement(anchor);
  for (const el of findSelectionOverlays()) {
    hideElement(el);
  }

  // Wrap the iframe so the loading indicator can sit over it (the iframe stays
  // laid out underneath, so it can render and report its height while covered).
  container = document.createElement("div");
  container.className = "ghp-preview-container";
  container.appendChild(overlay);
  container.appendChild(createLoadingElement());
  anchor.parentElement?.insertBefore(container, anchor);

  revealTimer = setTimeout(revealPreview, REVEAL_FALLBACK_MS);
}

/**
 * Build the loading indicator (spinner + label) shown over the preview until it
 * has rendered. Styled by `.ghp-preview-loading*` rules in content.css.
 */
function createLoadingElement(): HTMLElement {
  const el = document.createElement("div");
  el.className = "ghp-preview-loading";
  // Announce the status to assistive tech; the spinner is decorative.
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");

  const spinner = document.createElement("div");
  spinner.className = "ghp-preview-loading__spinner";
  spinner.setAttribute("aria-hidden", "true");
  el.appendChild(spinner);

  const label = document.createElement("div");
  label.className = "ghp-preview-loading__label";
  label.textContent = t("loadingPreview");
  el.appendChild(label);

  return el;
}

/** Remove the loading indicator, revealing the rendered preview underneath. */
function revealPreview(): void {
  if (revealTimer !== null) {
    clearTimeout(revealTimer);
    revealTimer = null;
  }
  container?.querySelector(".ghp-preview-loading")?.remove();
}

/**
 * Fetch a same-repo raw asset on behalf of the sandboxed preview, using the
 * page's GitHub session so private repositories work, then post the bytes back
 * to the sandbox. Requests outside the previewed repo/ref scope are refused.
 */
async function handleResourceRequest(id: unknown, url: unknown): Promise<void> {
  const reply = (payload: Record<string, unknown>) => {
    overlay?.contentWindow?.postMessage(
      { source: "github-html-preview", type: "resource-response", id, ...payload },
      "*"
    );
  };

  if (typeof id !== "string" || typeof url !== "string" || !currentLocation) {
    reply({ error: "Invalid resource request." });
    return;
  }

  const target = authenticatedRawUrl(url, currentLocation);
  if (!target) {
    reply({ error: "Resource is outside the previewed repository scope." });
    return;
  }

  try {
    const res = await fetch(target);
    const body = await res.arrayBuffer();
    reply({
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      contentType: res.headers.get("content-type") ?? "",
      body,
    });
  } catch (err) {
    reply({ error: err instanceof Error ? err.message : "Fetch failed." });
  }
}

/**
 * Fetch the previewed page's same-repo (in-scope) stylesheets up front, using
 * the page's GitHub session, so resolveHtml can inline them into the initial
 * srcdoc and the preview is styled on first paint. Out-of-scope stylesheets
 * (e.g. a CDN) are skipped — they load natively in the iframe. Never rejects;
 * any stylesheet that cannot be fetched is simply omitted (resolveHtml falls
 * back to fetching it at runtime).
 */
async function prefetchStylesheets(
  html: string,
  base: string,
  loc: BlobLocation
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(html, "text/html");
  } catch {
    return out;
  }

  const links = Array.from(
    doc.querySelectorAll('link[rel~="stylesheet"][href]')
  );
  await Promise.all(
    links.map(async (link) => {
      const href = link.getAttribute("href");
      if (!href) return;
      let abs: string;
      try {
        abs = new URL(href, base).href;
      } catch {
        return;
      }
      const target = authenticatedRawUrl(abs, loc);
      if (!target) return; // out of scope -> left to native loading
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PREFETCH_TIMEOUT_MS);
      try {
        const res = await fetch(target, { signal: controller.signal });
        if (!res.ok) return;
        out[abs] = await res.text();
      } catch {
        // Timed out or failed: leave it out; resolveHtml's runtime fallback
        // fetches it inside the iframe instead.
      } finally {
        clearTimeout(timer);
      }
    })
  );
  return out;
}

export function hidePreview(): void {
  if (messageListener) {
    window.removeEventListener("message", messageListener);
    messageListener = null;
  }
  if (revealTimer !== null) {
    clearTimeout(revealTimer);
    revealTimer = null;
  }
  // Removing the container takes the iframe (and loading indicator) with it.
  if (container) {
    container.remove();
    container = null;
  }
  overlay = null;
  for (const { el, previousDisplay } of hiddenElements) {
    el.style.display = previousDisplay;
  }
  hiddenElements = [];
  pending = null;
  pendingCss = null;
  currentLocation = null;
}

export function isPreviewVisible(): boolean {
  return overlay !== null;
}
