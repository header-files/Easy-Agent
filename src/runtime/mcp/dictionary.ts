/** Config dictionaries accept arbitrary keys without consulting prototypes. */
export function ownValue<T>(
  values: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

export function setOwn<T>(
  values: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(values, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
