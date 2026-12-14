export async function retryOnceWithTimeout(operation, { timeoutMs, onRetry } = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    let timeout;
    try {
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error(`Request timed out after ${timeoutMs / 1000} seconds`));
        }, timeoutMs);
      });
      return await Promise.race([operation(controller.signal), deadline]);
    } catch (error) {
      const failure = timedOut
        ? new Error(`Request timed out after ${timeoutMs / 1000} seconds`)
        : error;
      if (attempt === 2) throw failure;
      await onRetry?.(failure);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error("Request failed after retry");
}
