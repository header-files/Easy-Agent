import {
  InsufficientScopeError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
  UnsupportedProtocolVersionError,
} from '@modelcontextprotocol/client';

export type McpConnectionErrorCode =
  | 'authentication_failed'
  | 'permission_denied'
  | 'protocol_incompatible'
  | 'connection_timeout'
  | 'connection_closed'
  | 'connection_cancelled'
  | 'input_required_unsupported'
  | 'credential_unavailable'
  | 'tool_unavailable'
  | 'tool_contract_changed'
  | 'tool_discovery_failed'
  | 'transport_failed'
  | 'response_limit_exceeded'
  | 'cleanup_failed';

const MESSAGES: Record<McpConnectionErrorCode, string> = {
  authentication_failed: 'MCP server authentication failed.',
  permission_denied: 'MCP server access was denied.',
  protocol_incompatible: 'MCP protocol negotiation failed.',
  connection_timeout: 'MCP connection timed out.',
  connection_closed: 'MCP connection closed unexpectedly.',
  connection_cancelled: 'MCP connection was cancelled.',
  input_required_unsupported:
    'MCP tool requested interactive input that Easy Agent will not complete automatically.',
  credential_unavailable: 'MCP credential reference could not be resolved.',
  tool_unavailable: 'MCP tool generation is no longer available.',
  tool_contract_changed: 'MCP tool contract changed after binding.',
  tool_discovery_failed: 'MCP tool discovery failed.',
  transport_failed: 'MCP transport failed.',
  response_limit_exceeded: 'MCP HTTP response exceeds configured capacity.',
  cleanup_failed: 'MCP connection cleanup failed.',
};

export class McpConnectionError extends Error {
  readonly code: McpConnectionErrorCode;
  readonly status?: number;
  readonly sdkCode?: string;

  constructor(
    code: McpConnectionErrorCode,
    options: { status?: number; sdkCode?: string } = {},
  ) {
    super(MESSAGES[code]);
    this.name = 'McpConnectionError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.sdkCode !== undefined) this.sdkCode = options.sdkCode;
  }
}

export function mapMcpConnectionError(error: unknown): McpConnectionError {
  if (error instanceof McpConnectionError) return error;
  if (error instanceof UnauthorizedError) {
    return new McpConnectionError('authentication_failed', { status: 401 });
  }
  if (error instanceof InsufficientScopeError) {
    return new McpConnectionError('permission_denied', { status: 403 });
  }
  if (error instanceof SdkHttpError) {
    if (error.status === 401) {
      return new McpConnectionError('authentication_failed', {
        status: 401,
        sdkCode: error.code,
      });
    }
    if (error.status === 403) {
      return new McpConnectionError('permission_denied', {
        status: 403,
        sdkCode: error.code,
      });
    }
  }
  if (error instanceof UnsupportedProtocolVersionError) {
    return new McpConnectionError('protocol_incompatible');
  }
  if (error instanceof SdkError) {
    switch (error.code) {
      case SdkErrorCode.RequestTimeout:
        return new McpConnectionError('connection_timeout', {
          sdkCode: error.code,
        });
      case SdkErrorCode.ConnectionClosed:
      case SdkErrorCode.NotConnected:
        return new McpConnectionError('connection_closed', {
          sdkCode: error.code,
        });
      case SdkErrorCode.UnsupportedResultType:
      case SdkErrorCode.InputRequiredRoundsExceeded:
        return new McpConnectionError('input_required_unsupported', {
          sdkCode: error.code,
        });
      case SdkErrorCode.EraNegotiationFailed:
      case SdkErrorCode.MethodNotSupportedByProtocolVersion:
        return new McpConnectionError('protocol_incompatible', {
          sdkCode: error.code,
        });
      case SdkErrorCode.ListPaginationExceeded:
      case SdkErrorCode.InvalidResult:
        return new McpConnectionError('tool_discovery_failed', {
          sdkCode: error.code,
        });
      case SdkErrorCode.ClientHttpAuthentication:
        return new McpConnectionError('authentication_failed', {
          status: 401,
          sdkCode: error.code,
        });
      case SdkErrorCode.ClientHttpForbidden:
        return new McpConnectionError('permission_denied', {
          status: 403,
          sdkCode: error.code,
        });
      default:
        return new McpConnectionError('transport_failed', {
          sdkCode: error.code,
        });
    }
  }
  if (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  ) {
    return new McpConnectionError(
      error.name === 'AbortError'
        ? 'connection_cancelled'
        : 'connection_timeout',
    );
  }
  return new McpConnectionError('transport_failed');
}
