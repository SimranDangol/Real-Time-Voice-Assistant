/** High-water mark (256 KB) for outbound WebSocket backpressure. */
export const MAX_WS_BUFFERED_BYTES = 256 * 1024;

/** Return true when the client's send buffer exceeds the backpressure limit. */
export function shouldDropBinaryFrame(
  bufferedAmount: number,
  maxBytes: number = MAX_WS_BUFFERED_BYTES
): boolean {
  return bufferedAmount > maxBytes;
}
