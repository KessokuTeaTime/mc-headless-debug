import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import {
  rpcResponseSchema,
  type Endpoint,
  type RpcMethod
} from '@mc-headless-debug/protocol';
import {
  recordRpcTimeline,
  resolveTimelineDestination,
  type TimelineDestination
} from './timeline.js';
import { recordSuccessfulRpc } from './recording.js';
import { authorizeManagedRpc, completeManagedRpc } from './ownership.js';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_RPC_TIMEOUT_MS = 600_000;

export class BridgeRpcError extends Error {
  public constructor(
    message: string,
    public readonly code: number,
    public readonly data?: unknown
  ) {
    super(message);
  }
}

export class RpcClient {
  private timelineDestination: TimelineDestination | undefined;

  public constructor(
    private readonly endpoint: Endpoint,
    private readonly token: string,
    private readonly owner?: string,
    private readonly bypassOwnership = false
  ) {
  }

  public get managedGame(): string | undefined {
    if (!this.timelineDestination?.session) return undefined;
    return join(dirname(this.endpoint.tokenFile), 'game');
  }

  public get managedScreenshots(): string | undefined {
    const game = this.managedGame;
    return game && join(game, 'screenshots');
  }

  public static async fromEndpoint(endpoint: Endpoint, owner?: string): Promise<RpcClient> {
    const [content, timelineDestination] = await Promise.all([
      readFile(endpoint.tokenFile, 'utf8'),
      resolveTimelineDestination(endpoint)
    ]);
    const token = content.trim();
    if (!/^[0-9a-f]{64}$/.test(token)) {
      throw new Error('Bridge token must be exactly 64 lowercase hexadecimal characters');
    }
    const client = new RpcClient(endpoint, token, owner);
    client.timelineDestination = timelineDestination;
    return client;
  }

  public async call(
    method: RpcMethod,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000
  ): Promise<unknown> {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_RPC_TIMEOUT_MS) {
      throw new Error(`RPC timeout must be an integer from 1 to ${MAX_RPC_TIMEOUT_MS} ms`);
    }
    const managed = this.timelineDestination !== undefined;
    if (managed && !this.bypassOwnership) await authorizeManagedRpc(this.endpoint, method, this.owner);
    const id = randomUUID();
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const { promise: response, resolve, reject } = Promise.withResolvers<unknown>();
    const socket = createConnection({
      host: this.endpoint.host,
      port: this.endpoint.port
    });
    let buffer = '';
    let settled = false;

    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      action();
    };
    const timeout = setTimeout(() => {
      finish(() => reject(
        new Error(`RPC call timed out after ${timeoutMs} ms: ${method}`)
      ));
    }, timeoutMs);

    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id,
        token: this.token,
        method,
        params,
        timeoutMs
      })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_RESPONSE_BYTES) {
        finish(() => reject(new Error('RPC response exceeds 16 MiB')));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const rpcResponse = rpcResponseSchema.parse(
          JSON.parse(buffer.slice(0, newline))
        );
        if (rpcResponse.id !== id) {
          throw new Error(`RPC response ID mismatch: expected ${id}, got ${rpcResponse.id}`);
        }
        const rpcError = rpcResponse.error;
        if (rpcError) {
          finish(() => reject(new BridgeRpcError(
            rpcError.message,
            rpcError.code,
            rpcError.data
          )));
        } else {
          finish(() => resolve(rpcResponse.result));
        }
      } catch (error) {
        finish(() => reject(error));
      }
    });
    socket.on('error', (error) => {
      finish(() => reject(error));
    });
    socket.on('end', () => {
      finish(() => reject(new Error('Bridge closed before returning a response')));
    });
    socket.on('close', () => {
      finish(() => reject(new Error('Bridge connection closed unexpectedly')));
    });
    const destination = this.timelineDestination;
    if (destination === undefined) return response;
    return response.then(
      async result => {
        if (!this.bypassOwnership) await completeManagedRpc(this.endpoint, method, this.owner);
        await Promise.all([
          recordRpcTimeline(
            destination, method, params, startedAt, Date.now() - started, { result }
          ).catch(error => console.error('Could not append RPC timeline:', error)),
          recordSuccessfulRpc(destination, method, params, result)
        ]);
        return result;
      },
      async error => {
        await recordRpcTimeline(
          destination, method, params, startedAt, Date.now() - started, { error }
        ).catch(error => console.error('Could not append RPC timeline:', error));
        throw error;
      }
    );
  }
}
