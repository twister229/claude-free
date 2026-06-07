/**
 * SSE (Server-Sent Events) parsing and serialization helpers.
 *
 * Used on both edges:
 *  - parse an upstream provider's SSE byte stream into JSON data events
 *  - serialize canonical Anthropic events back out to the client as SSE
 */

/**
 * Parse a byte stream (ReadableStream of Uint8Array, e.g. fetch response body)
 * into successive SSE `data:` payloads as strings. Yields the raw data string
 * for each event (without the `data: ` prefix). Skips comments and blank
 * separators. The caller decides how to JSON.parse and what `[DONE]` means.
 */
export async function* parseSSE(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE events are separated by a blank line. Normalize CRLF.
      let sepIndex: number;
      // Handle both \n\n and \r\n\r\n separators.
      while (
        (sepIndex = indexOfEventBoundary(buffer)) !== -1
      ) {
        const rawEvent = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex).replace(/^(\r?\n){1,2}/, "");
        const data = extractData(rawEvent);
        if (data !== null) yield data;
      }
    }
    // Flush any trailing event without a terminating blank line.
    const tail = extractData(buffer);
    if (tail !== null) yield tail;
  } finally {
    reader.releaseLock();
  }
}

function indexOfEventBoundary(buf: string): number {
  const lf = buf.indexOf("\n\n");
  const crlf = buf.indexOf("\r\n\r\n");
  if (lf === -1) return crlf;
  if (crlf === -1) return lf;
  return Math.min(lf, crlf);
}

/**
 * From a raw SSE event block (possibly multi-line), join all `data:` lines.
 * Returns null if the block has no data lines (e.g. comment-only or event:).
 */
function extractData(rawEvent: string): string | null {
  const lines = rawEvent.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (dataLines.length === 0) return null;
  return dataLines.join("\n");
}

/**
 * Serialize an Anthropic SSE event for the wire. Anthropic uses a named
 * `event:` line plus a `data:` JSON line.
 */
export function serializeAnthropicSSE(event: { type: string }): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}
