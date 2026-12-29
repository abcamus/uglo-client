export class McpError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: any
  ) {
    super(message);
    this.name = 'McpError';
  }

  toJsonRpc(id: number | string | null) {
    return {
      jsonrpc: '2.0' as const,
      error: {
        code: this.code,
        message: this.message,
        data: this.data,
      },
      id,
    };
  }
}

export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  CloudProviderError: -32000,
  AuthError: -32001,
  FileNotFound: -32002,
  PermissionDenied: -32003,
} as const;
