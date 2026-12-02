import { McpConnectionError } from './errors.ts';

/** Bound decompressed bytes before SDK text accumulation / JSON parsing. */
export function createBoundedMcpFetch(
  maxBytes: number,
  baseFetch: typeof globalThis.fetch = globalThis.fetch,
  onLimit: () => void = () => {},
): typeof globalThis.fetch {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
    throw new TypeError('Invalid MCP HTTP response limit.');
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (!response.body) return response;
    const sse =
      response.headers
        .get('content-type')
        ?.split(';')[0]
        ?.trim()
        .toLowerCase() === 'text/event-stream';
    const fail = () => {
      onLimit();
      return new McpConnectionError('response_limit_exceeded');
    };
    const length = response.headers.get('content-length');
    if (
      !sse &&
      length !== null &&
      /^\d+$/.test(length) &&
      Number(length) > maxBytes
    ) {
      const error = fail();
      void response.body.cancel(error).catch(() => {});
      throw error;
    }
    const reader = response.body.getReader();
    let bytes = 0;
    let lineBytes = 0;
    let previousCR = false;
    let pendingEventEnd = false;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) {
              controller.close();
              reader.releaseLock();
              return;
            }
            if (!sse) {
              bytes += chunk.value.byteLength;
              if (bytes > maxBytes) throw fail();
            } else {
              // Count complete SSE events, including comments and event/id lines.
              // CR, LF and CRLF are all line delimiters, including across chunks.
              for (const byte of chunk.value) {
                if (previousCR && byte === 10) {
                  if (++bytes > maxBytes) throw fail();
                  if (pendingEventEnd) bytes = 0;
                  pendingEventEnd = false;
                  previousCR = false;
                  continue;
                }
                if (pendingEventEnd) {
                  bytes = 0;
                  pendingEventEnd = false;
                }
                previousCR = false;
                if (++bytes > maxBytes) throw fail();
                if (byte === 10 || byte === 13) {
                  if (lineBytes === 0) {
                    if (byte === 13) pendingEventEnd = true;
                    else bytes = 0;
                  }
                  lineBytes = 0;
                  previousCR = byte === 13;
                } else lineBytes++;
              }
            }
            controller.enqueue(chunk.value);
          } catch (error) {
            void reader.cancel(error).catch(() => {});
            controller.error(error);
          }
        },
        async cancel(reason) {
          await reader.cancel(reason);
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
