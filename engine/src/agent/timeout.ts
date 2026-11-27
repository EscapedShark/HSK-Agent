export async function withTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  onTimeout: () => Error,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(onTimeout());
        controller.abort();
      }, timeoutMs);
    });
    return await Promise.race([timeout, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}
