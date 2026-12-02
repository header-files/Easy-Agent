/** Validate and count JSON bytes without building a second serialized payload. */
export class McpJsonCapacityError extends Error {
  readonly kind: 'invalid' | 'capacity';
  constructor(kind: 'invalid' | 'capacity') {
    super('Invalid or oversized MCP JSON.');
    this.kind = kind;
  }
}

export function measureMcpJson(
  value: unknown,
  maxBytes: number,
  maxDepth = 64,
): number {
  let used = 0;
  const ancestors = new Set<object>();
  function account(bytes: number) {
    used += bytes;
    if (used > maxBytes) throw new McpJsonCapacityError('capacity');
  }
  function string(text: string) {
    account(2);
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code < 32) account([8, 9, 10, 12, 13].includes(code) ? 2 : 6);
      else if (code === 34 || code === 92) account(2);
      else if (code < 128) account(1);
      else if (code < 2048) account(2);
      else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        text.charCodeAt(index + 1) >= 0xdc00 &&
        text.charCodeAt(index + 1) <= 0xdfff
      ) {
        account(4);
        index++;
      } else account(code >= 0xd800 && code <= 0xdfff ? 6 : 3);
    }
  }
  function visit(item: unknown, depth: number): void {
    if (depth > maxDepth) throw new McpJsonCapacityError('invalid');
    if (item === null) {
      account(4);
      return;
    }
    if (typeof item === 'string') {
      string(item);
      return;
    }
    if (typeof item === 'boolean') {
      account(item ? 4 : 5);
      return;
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      account(String(item).length);
      return;
    }
    if (
      typeof item !== 'object' ||
      ancestors.has(item) ||
      (!Array.isArray(item) &&
        ![Object.prototype, null].includes(Object.getPrototypeOf(item)))
    )
      throw new McpJsonCapacityError('invalid');
    ancestors.add(item);
    account(2);
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index++) {
        if (index > 0) account(1);
        visit(item[index], depth + 1);
      }
    } else {
      let count = 0;
      for (const key of Object.keys(item)) {
        if (count++ > 0) account(1);
        string(key);
        account(1);
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!('value' in descriptor)) throw new McpJsonCapacityError('invalid');
        visit(descriptor.value, depth + 1);
      }
    }
    ancestors.delete(item);
  }
  visit(value, 0);
  return used;
}
