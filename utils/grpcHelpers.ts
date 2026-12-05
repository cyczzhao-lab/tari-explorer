export interface CollectStreamOptions {
  maxItems?: number;
  signal?: AbortSignal;
}

/**
 * Type guard to check if a value is an AsyncIterable
 */
export function isAsyncIterable(value: any): value is AsyncIterable<any> {
  return value != null && typeof value[Symbol.asyncIterator] === "function";
}

/**
 * Collects all values from an AsyncIterable into an array
 */
export async function collectAsyncIterable<T>(
  asyncIterable: AsyncIterable<T>,
  options?: CollectStreamOptions,
): Promise<T[]> {
  if (options?.signal?.aborted) {
    throw options.signal.reason ?? new Error("Operation was aborted");
  }
  if (
    options?.maxItems !== undefined &&
    (!Number.isInteger(options.maxItems) || options.maxItems < 0)
  ) {
    throw new RangeError(
      `maxItems must be a non-negative integer, got ${options.maxItems}`,
    );
  }
  if (options?.maxItems === 0) {
    const iterator = asyncIterable[Symbol.asyncIterator]();
    await iterator.return?.();
    return [];
  }

  const results: T[] = [];
  for await (const item of asyncIterable) {
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? new Error("Operation was aborted");
    }
    results.push(item);
    if (options?.maxItems !== undefined && results.length >= options.maxItems) {
      break;
    }
  }
  return results;
}

/**
 * Helper function that automatically handles Promise, AsyncIterable, and
 * Promise<AsyncIterable> return types.
 */
export async function handleGrpcResult<T>(
  result: Promise<T | AsyncIterable<T>> | AsyncIterable<T>,
): Promise<T | T[]> {
  const resolved = isAsyncIterable(result) ? result : await result;
  if (isAsyncIterable(resolved)) {
    return await collectAsyncIterable(resolved);
  }
  return resolved;
}
