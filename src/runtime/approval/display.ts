import type { ApprovalRequest } from './types.ts';
/**
 * Credential-like token: stops at whitespace and Shell metacharacters so
 * `abc&&rm` / `abc;touch` / `abc|sh` keep the operator and following command.
 */
const CREDENTIAL_TOKEN = '[A-Za-z0-9._~+/=\\-]+';

/**
 * Heuristic display redaction for Shell commands. Not a secret detector:
 * approval still binds the full frozen command via argsHash / executor args.
 *
 * Patterns must redact only the credential token — never consume shell
 * metacharacters or following commands (`&&`, `|`, `;`, etc.).
 */
export function redactCommandForDisplay(command: string): {
  text: string;
  redacted: boolean;
} {
  let text = command;
  const before = text;
  // Redact the scheme and its credential as one header value. Older display
  // records sometimes hid only the scheme, so sanitize those on read too.
  text = text.replace(
    new RegExp(
      `\\bAuthorization\\s*:\\s*(Bearer|Basic|<redacted>)\\s+(['"]?)${CREDENTIAL_TOKEN}\\2`,
      'gi',
    ),
    (_match, scheme: string) =>
      scheme !== '<redacted>'
        ? `Authorization: ${scheme} <redacted>`
        : 'Authorization:<redacted>',
  );
  text = text.replace(
    new RegExp(
      `\\bAuthorization\\s*:\\s*(?!(?:Bearer|Basic)\\b)${CREDENTIAL_TOKEN}`,
      'gi',
    ),
    'Authorization:<redacted>',
  );
  text = text.replace(
    new RegExp(`\\b(Bearer|Basic)\\s+${CREDENTIAL_TOKEN}`, 'gi'),
    '$1 <redacted>',
  );
  text = text.replace(
    new RegExp(
      `\\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key)\\s*[=:]\\s*(['"]?)(${CREDENTIAL_TOKEN})\\2`,
      'gi',
    ),
    (match, key: string) =>
      `${key}${match.includes('=') ? '=' : ':'}<redacted>`,
  );
  text = text.replace(
    new RegExp(
      `(--?(?:password|passwd|token|secret|api[_-]?key))\\s+(['"]?)(${CREDENTIAL_TOKEN})\\2`,
      'gi',
    ),
    (_match, key: string) => `${key} <redacted>`,
  );
  text = text.replace(/\bsk-[A-Za-z0-9]{16,}\b/g, '<redacted>');
  text = text.replace(/\bghp_[A-Za-z0-9]{20,}\b/g, '<redacted>');
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '<redacted>');
  return { text, redacted: text !== before };
}

export function displayArguments(request: ApprovalRequest) {
  return Object.fromEntries(
    Object.entries(request.arguments).map(([key, value]) => {
      if (
        key === 'command' &&
        request.toolName === 'terminal' &&
        typeof value === 'string'
      )
        return [key, redactCommandForDisplay(value).text];
      if (
        key === 'path' &&
        ['write_file', 'edit_file', 'create_directory'].includes(
          request.toolName,
        ) &&
        typeof value === 'string'
      )
        return [key, value];
      if (request.toolName === 'prepare_skill_script') {
        if (
          (key === 'skillId' || key === 'scriptPath') &&
          typeof value === 'string'
        )
          return [key, value];
        if (
          key === 'includePaths' &&
          Array.isArray(value) &&
          value.every((path) => typeof path === 'string')
        )
          return [key, Object.freeze([...value])];
      }
      if (key === 'overwrite' && typeof value === 'boolean')
        return [key, value];
      return [
        key,
        typeof value === 'string'
          ? `<redacted ${Buffer.byteLength(value)} bytes>`
          : '<redacted>',
      ];
    }),
  );
}

export function publicApproval(request: ApprovalRequest): ApprovalRequest {
  return Object.freeze({
    ...request,
    arguments: Object.freeze(displayArguments(request)),
  });
}
