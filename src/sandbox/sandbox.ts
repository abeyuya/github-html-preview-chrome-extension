import { resolveHtml } from "./resolveHtml";

interface RenderMessage {
  source: "github-html-preview";
  type: "render";
  html: string;
  base: string;
  htmlBase: string;
  /** Prefetched stylesheet contents keyed by absolute raw URL. */
  cssContents: Record<string, string>;
}

function isRenderMessage(data: unknown): data is RenderMessage {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as RenderMessage).source === "github-html-preview" &&
    (data as RenderMessage).type === "render" &&
    typeof (data as RenderMessage).html === "string" &&
    typeof (data as RenderMessage).base === "string" &&
    typeof (data as RenderMessage).htmlBase === "string" &&
    typeof (data as RenderMessage).cssContents === "object" &&
    (data as RenderMessage).cssContents !== null
  );
}

let frame: HTMLIFrameElement | null = null;

function render(html: string): void {
  if (frame) {
    frame.remove();
  }
  frame = document.createElement("iframe");
  // Run the previewed HTML's JavaScript inside this isolated iframe. It stays
  // within the MV3 sandbox page (opaque origin, no extension privileges, no
  // same-origin access to GitHub), and "allow-same-origin" is intentionally
  // omitted so the framed content cannot drop its own sandbox; the opaque
  // origin still loads CORS-enabled assets from raw.githubusercontent.com.
  // `allow-popups-to-escape-sandbox` lets links the preview opens in a new tab
  // (rewritten relative `<a>` links target github.com's blob view) load as a
  // normal, un-sandboxed page rather than an opaque-origin sandboxed one. This
  // applies to any popup the previewed page opens (e.g. `window.open`), not just
  // our rewritten links; that is acceptable because such a popup is a normal
  // top-level context at its own origin and gains no extension/GitHub-session
  // privileges — the security boundary (no `allow-same-origin` here) is intact.
  frame.setAttribute(
    "sandbox",
    "allow-scripts allow-popups allow-forms allow-popups-to-escape-sandbox"
  );
  frame.srcdoc = html;
  document.body.appendChild(frame);
}

function isContentHeightMessage(
  data: unknown
): data is { source: string; type: string; height: number } {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { source?: unknown }).source === "github-html-preview" &&
    (data as { type?: unknown }).type === "content-height" &&
    typeof (data as { height?: unknown }).height === "number"
  );
}

function isPreviewMessage(data: unknown): data is { type: string } {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { source?: unknown }).source === "github-html-preview" &&
    typeof (data as { type?: unknown }).type === "string"
  );
}

window.addEventListener("message", (event: MessageEvent) => {
  // Height reports come from the inner preview iframe; relay them to the
  // content script so it can resize the overlay iframe to fit the content.
  if (event.source === frame?.contentWindow && isContentHeightMessage(event.data)) {
    if (window.parent !== window) {
      window.parent.postMessage(event.data, "*");
    }
    return;
  }

  // Relay the resource proxy protocol: requests from the previewed iframe
  // bubble up to the content script, responses come back down to the frame.
  if (isPreviewMessage(event.data)) {
    if (
      event.data.type === "resource-request" &&
      frame &&
      event.source === frame.contentWindow
    ) {
      window.parent.postMessage(event.data, "*");
      return;
    }
    if (
      event.data.type === "resource-response" &&
      event.source === window.parent
    ) {
      frame?.contentWindow?.postMessage(event.data, "*");
      return;
    }
  }

  if (!isRenderMessage(event.data)) return;
  render(
    resolveHtml(
      event.data.html,
      event.data.base,
      event.data.htmlBase,
      event.data.cssContents
    )
  );
});

// Tell the content script we are ready to receive the HTML.
if (window.parent !== window) {
  window.parent.postMessage(
    { source: "github-html-preview", type: "ready" },
    "*"
  );
}
