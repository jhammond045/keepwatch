/** Returns a gate that opens at most once every `ms`, counting from when it was made. */
export function throttle(ms: number, now: () => number = Date.now) {
  let last = now();
  return () => {
    if (now() - last < ms) return false;
    last = now();
    return true;
  };
}
