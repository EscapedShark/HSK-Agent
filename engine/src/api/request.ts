import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

const MAX_BODY_BYTES = 32 * 1024;

export class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function readLocalJson(
  request: IncomingMessage, address: AddressInfo | string | null,
): Promise<Record<string, unknown>> {
  const { origin, 'x-hsk-local': local, 'content-type': contentType } = request.headers;
  // Use the listening socket as the authority for the permitted origin.
  const host = address && typeof address !== 'string'
    ? address.family === 'IPv6' ? `[${address.address}]` : address.address : null;
  const ownOrigin = host && address && typeof address !== 'string' ? new URL(`http://${host}:${address.port}`).origin : null;
  if (local !== '1' || (origin !== undefined && origin !== ownOrigin)) {
    throw new RequestError(403, 'expected X-HSK-Local: 1 and a same-origin request');
  }
  if (contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'expected application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the iterator early must not destroy the socket before the 413 response.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new RequestError(413, 'JSON body is too large');
    }
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'invalid JSON body');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'JSON body must be an object');
  }
  return body as Record<string, unknown>;
}
