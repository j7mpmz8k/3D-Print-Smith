import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { BadRequestError } from '../errors';

interface Ipv4Cidr {
  network: number;
  mask: number;
}

const BLOCKED_IPV4_CIDRS: Ipv4Cidr[] = [
  { network: 0x00000000, mask: 0xff000000 }, // 0.0.0.0/8
  { network: 0x0a000000, mask: 0xff000000 }, // 10.0.0.0/8
  { network: 0x64400000, mask: 0xffc00000 }, // 100.64.0.0/10 (CGNAT & Alibaba IMDS)
  { network: 0x7f000000, mask: 0xff000000 }, // 127.0.0.0/8 (loopback)
  { network: 0xa9fe0000, mask: 0xffff0000 }, // 169.254.0.0/16 (link-local & AWS/GCP IMDS)
  { network: 0xac100000, mask: 0xfff00000 }, // 172.16.0.0/12
  { network: 0xc0000000, mask: 0xffffff00 }, // 192.0.0.0/24 (Oracle IMDS 192.0.0.192)
  { network: 0xc0000200, mask: 0xffffff00 }, // 192.0.2.0/24 (TEST-NET-1)
  { network: 0xc0a80000, mask: 0xffff0000 }, // 192.168.0.0/16
  { network: 0xc6120000, mask: 0xfffe0000 }, // 198.18.0.0/15 (benchmarking)
  { network: 0xc6336400, mask: 0xffffff00 }, // 198.51.100.0/24 (TEST-NET-2)
  { network: 0xcb007100, mask: 0xffffff00 }, // 203.0.113.0/24 (TEST-NET-3)
  { network: 0xe0000000, mask: 0xf0000000 }, // 224.0.0.0/4 (multicast)
  { network: 0xf0000000, mask: 0xf0000000 }, // 240.0.0.0/4 (reserved & broadcast)
];

const IPV4_LOOPBACK_EXACT = 0x7f000001; // 127.0.0.1

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.internal',
  '.local',
  '.localhost',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.localtest.me',
  '.lvh.me',
];

const BLOCKED_EXACT_HOSTNAMES = [
  'nip.io',
  'sslip.io',
  'xip.io',
  'localtest.me',
  'lvh.me',
];

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export function isLocalAiUrlAllowed(): boolean {
  const configured = process.env.ALLOW_LOCAL_AI_URLS;
  if (configured === 'true') {
    return true;
  }
  if (configured === 'false') {
    return false;
  }
  return process.env.NODE_ENV !== 'production';
}

function stripTrailingDotsAndBrackets(rawHostname: string): string {
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

function parseIpv4ToUint32(address: string): number | null {
  if (net.isIP(address) !== 4) {
    return null;
  }
  const octets = address.split('.');
  if (octets.length !== 4) {
    return null;
  }
  let value = 0;
  for (const octetStr of octets) {
    const octet = Number(octetStr);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isIpv4BlockedUint32(value: number, allowLoopbackExact: boolean): boolean {
  if (allowLoopbackExact && value === IPV4_LOOPBACK_EXACT) {
    return false;
  }
  for (const cidr of BLOCKED_IPV4_CIDRS) {
    if (((value & cidr.mask) >>> 0) === cidr.network) {
      return true;
    }
  }
  return false;
}

function parseIpv6ToBigInt(address: string): bigint | null {
  if (address.includes('%') || net.isIP(address) !== 6) {
    return null;
  }
  let normalized = address.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Suffix = normalized.slice(lastColon + 1);
    const ipv4Num = parseIpv4ToUint32(ipv4Suffix);
    if (ipv4Num === null) {
      return null;
    }
    const highHex = ((ipv4Num >>> 16) & 0xffff).toString(16);
    const lowHex = (ipv4Num & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${highHex}:${lowHex}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }
  const leftParts = halves[0].length > 0 ? halves[0].split(':') : [];
  const rightParts = halves.length === 2 && halves[1].length > 0 ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 1) {
      return null;
    }
    const zeros: string[] = [];
    while (zeros.length < missing) {
      zeros.push('0');
    }
    groups = [...leftParts, ...zeros, ...rightParts];
  } else {
    groups = leftParts;
  }

  if (groups.length !== 8) {
    return null;
  }

  let result = 0n;
  for (const group of groups) {
    if (group.length === 0 || group.length > 4 || !/^[0-9a-f]+$/.test(group)) {
      return null;
    }
    const parsedGroup = Number.parseInt(group, 16);
    result = (result << 16n) | BigInt(parsedGroup);
  }
  return result;
}

function isIpv6BlockedBigInt(addr: bigint, allowLoopbackExact: boolean): boolean {
  // ::/128 (unspecified)
  if (addr === 0n) {
    return true;
  }
  // ::1/128 (loopback)
  if (addr === 1n) {
    return !allowLoopbackExact;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6) — unwrap and always disallow loopback
  if ((addr >> 32n) === 0xffffn) {
    const ipv4 = Number(addr & 0xffffffffn);
    return isIpv4BlockedUint32(ipv4, false);
  }
  // ::/96 (deprecated IPv4-compatible, e.g. [::169.254.169.254])
  if ((addr >> 32n) === 0n) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if ((addr >> 32n) === 0x0064ff9b0000000000000000n) {
    return true;
  }
  // 64:ff9b:1::/48 (NAT64 local-use prefix)
  if ((addr >> 80n) === 0x0064ff9b0001n) {
    return true;
  }
  // 100::/64 (discard-only)
  if ((addr >> 64n) === 0x0100000000000000n) {
    return true;
  }
  // 2001:db8::/32 (documentation)
  if ((addr >> 96n) === 0x20010db8n) {
    return true;
  }
  // 2002::/16 (6to4)
  if ((addr >> 112n) === 0x2002n) {
    return true;
  }
  // fc00::/7 (unique local addresses, includes fd00:ec2::254)
  if ((addr >> 121n) === 0x7en) {
    return true;
  }
  // fe80::/10 (link-local)
  if ((addr >> 118n) === 0x3fan) {
    return true;
  }
  // ff00::/8 (multicast)
  if ((addr >> 120n) === 0xffn) {
    return true;
  }
  return false;
}

function isIpAddressAllowed(address: string, allowLoopbackExact: boolean): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    const parsed = parseIpv4ToUint32(address);
    return parsed !== null && !isIpv4BlockedUint32(parsed, allowLoopbackExact);
  }
  if (family === 6) {
    const parsed = parseIpv6ToBigInt(address);
    return parsed !== null && !isIpv6BlockedBigInt(parsed, allowLoopbackExact);
  }
  return false;
}

export function isAllowedLoopbackHost(rawHostname: string): boolean {
  const host = stripTrailingDotsAndBrackets(rawHostname);
  if (host === 'localhost' || host === '127.0.0.1') {
    return true;
  }
  if (net.isIP(host) === 6) {
    return parseIpv6ToBigInt(host) === 1n;
  }
  return false;
}

function isHostnameStaticBlocked(rawHostname: string, allowLocal: boolean): boolean {
  if (rawHostname.includes('%')) {
    return true;
  }
  const host = stripTrailingDotsAndBrackets(rawHostname);
  if (host.length === 0) {
    return true;
  }

  const ipFamily = net.isIP(host);
  if (ipFamily === 4) {
    const parsed = parseIpv4ToUint32(host);
    if (parsed === null) {
      return true;
    }
    return isIpv4BlockedUint32(parsed, allowLocal);
  }
  if (ipFamily === 6) {
    const parsed = parseIpv6ToBigInt(host);
    if (parsed === null) {
      return true;
    }
    return isIpv6BlockedBigInt(parsed, allowLocal);
  }

  if (host === 'localhost') {
    return !allowLocal;
  }
  if (!host.includes('.')) {
    return true;
  }
  for (const exact of BLOCKED_EXACT_HOSTNAMES) {
    if (host === exact) {
      return true;
    }
  }
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function canonicalizeUrl(parsed: URL): string {
  let pathname = parsed.pathname;
  while (pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  return `${parsed.origin}${pathname}`;
}

export function validateAndCanonicalizeAiBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BadRequestError('baseUrl must be a valid https:// URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.length === 0
  ) {
    throw new BadRequestError('baseUrl must be a valid https:// URL');
  }
  if (
    /\s/.test(rawUrl) ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new BadRequestError(
      'baseUrl must not contain credentials, query strings, fragments, or whitespace',
    );
  }

  const allowLocal = isLocalAiUrlAllowed();
  if (isHostnameStaticBlocked(parsed.hostname, allowLocal)) {
    throw new BadRequestError(
      'baseUrl must not target private, loopback, link-local, or cloud metadata addresses',
    );
  }

  if (parsed.protocol === 'http:' && (!allowLocal || !isAllowedLoopbackHost(parsed.hostname))) {
    throw new BadRequestError('baseUrl must use https:// for remote providers');
  }

  return canonicalizeUrl(parsed);
}

export function assertSafeAiEndpointUrl(endpoint: string, allowLocal?: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new BadRequestError('baseUrl must be a valid https:// URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.length === 0
  ) {
    throw new BadRequestError('baseUrl must be a valid https:// URL');
  }
  const effectiveAllowLocal = allowLocal === undefined ? isLocalAiUrlAllowed() : allowLocal;
  if (isHostnameStaticBlocked(parsed.hostname, effectiveAllowLocal)) {
    throw new BadRequestError(
      'baseUrl must not target private, loopback, link-local, or cloud metadata addresses',
    );
  }
  if (
    parsed.protocol === 'http:' &&
    (!effectiveAllowLocal || !isAllowedLoopbackHost(parsed.hostname))
  ) {
    throw new BadRequestError('baseUrl must use https:// for remote providers');
  }
  return parsed;
}

export async function defaultDnsLookup(hostname: string): Promise<ResolvedAddress[]> {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  const results: ResolvedAddress[] = [];
  for (const record of records) {
    results.push({ address: record.address, family: record.family });
  }
  return results;
}

export async function resolveAndValidateHost(
  rawHostname: string,
  dnsLookup: DnsLookupFn,
  allowLocal: boolean,
): Promise<ResolvedAddress> {
  if (isHostnameStaticBlocked(rawHostname, allowLocal)) {
    throw new BadRequestError(
      'baseUrl must not target private, loopback, link-local, or cloud metadata addresses',
    );
  }

  const host = stripTrailingDotsAndBrackets(rawHostname);
  const ipFamily = net.isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    return { address: host, family: ipFamily };
  }

  let resolved: ResolvedAddress[];
  try {
    resolved = await dnsLookup(host);
  } catch {
    throw new BadRequestError('Unable to resolve provider hostname');
  }

  if (resolved.length === 0) {
    throw new BadRequestError('Unable to resolve provider hostname');
  }

  const allowLoopbackResolution = allowLocal && host === 'localhost';
  for (const record of resolved) {
    if (!isIpAddressAllowed(record.address, allowLoopbackResolution)) {
      throw new BadRequestError(
        'baseUrl resolves to a disallowed private, loopback, or metadata IP address',
      );
    }
  }

  if (allowLoopbackResolution) {
    for (const record of resolved) {
      if (record.family === 4) {
        return record;
      }
    }
  }

  return resolved[0];
}

function normalizeRequestHeaders(rawHeaders: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (rawHeaders === undefined) {
    return result;
  }
  const headers = new Headers(rawHeaders);
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function incomingHeadersToWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function extractRequestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

export function createPinnedSafeFetch(
  dnsLookup: DnsLookupFn,
  allowLocalOverride?: boolean,
): typeof fetch {
  const pinnedFetch: typeof fetch = async (input, init) => {
    const urlString = extractRequestUrl(input);
    const allowLocal =
      allowLocalOverride === undefined ? isLocalAiUrlAllowed() : allowLocalOverride;
    const parsed = assertSafeAiEndpointUrl(urlString, allowLocal);
    const pinned = await resolveAndValidateHost(parsed.hostname, dnsLookup, allowLocal);

    const method = init !== undefined && init.method !== undefined ? init.method : 'GET';
    const headers = normalizeRequestHeaders(init === undefined ? undefined : init.headers);
    const signal = init !== undefined && init.signal !== undefined && init.signal !== null
      ? init.signal
      : null;

    if (signal !== null && signal.aborted) {
      throw createAbortError(signal);
    }

    let bodyBuffer: Buffer | null = null;
    if (init !== undefined && init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') {
        bodyBuffer = Buffer.from(init.body, 'utf8');
      } else if (init.body instanceof Uint8Array) {
        bodyBuffer = Buffer.from(init.body);
      } else {
        throw new BadRequestError('Unsupported request body type');
      }
      headers['content-length'] = String(bodyBuffer.byteLength);
    }

    const hostWithoutBrackets = stripTrailingDotsAndBrackets(parsed.hostname);
    const isHttps = parsed.protocol === 'https:';
    let port = isHttps ? 443 : 80;
    if (parsed.port.length > 0) {
      port = Number(parsed.port);
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const finishReject = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (signal !== null) {
          signal.removeEventListener('abort', onAbort);
        }
        reject(err);
      };

      const lookup: http.ClientRequestArgs['lookup'] = (
        _hostname,
        options,
        callback,
      ) => {
        if (
          typeof options === 'object' &&
          options !== null &&
          'all' in options &&
          options.all === true
        ) {
          (
            callback as (
              err: NodeJS.ErrnoException | null,
              addresses: dns.LookupAddress[],
            ) => void
          )(null, [{ address: pinned.address, family: pinned.family }]);
          return;
        }
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            address: string,
            family: number,
          ) => void
        )(null, pinned.address, pinned.family);
      };

      const requestOptions: https.RequestOptions = {
        protocol: parsed.protocol,
        hostname: hostWithoutBrackets,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        lookup,
        agent: false,
      };
      if (isHttps && net.isIP(hostWithoutBrackets) === 0) {
        requestOptions.servername = hostWithoutBrackets;
      }

      const transport = isHttps ? https : http;
      const req = transport.request(requestOptions, (res) => {
        const statusCode = res.statusCode === undefined ? 500 : res.statusCode;
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          finishReject(new TypeError('Unexpected redirect'));
          return;
        }

        const webHeaders = incomingHeadersToWebHeaders(res.headers);
        let closed = false;
        const removeAbortListener = (): void => {
          if (signal !== null) {
            signal.removeEventListener('abort', onAbort);
          }
        };
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            res.on('data', (chunk: Buffer) => {
              if (closed) {
                return;
              }
              controller.enqueue(Uint8Array.from(chunk));
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                res.pause();
              }
            });
            res.on('end', () => {
              if (closed) {
                return;
              }
              closed = true;
              removeAbortListener();
              controller.close();
            });
            res.on('error', (err) => {
              if (closed) {
                return;
              }
              closed = true;
              removeAbortListener();
              controller.error(err);
            });
            res.on('close', () => {
              if (closed || res.complete) {
                return;
              }
              closed = true;
              removeAbortListener();
              const closeErr =
                signal !== null && signal.aborted
                  ? createAbortError(signal)
                  : new Error('Upstream connection closed prematurely');
              controller.error(closeErr);
            });
            res.pause();
          },
          pull() {
            if (!closed) {
              res.resume();
            }
          },
          cancel() {
            if (closed) {
              return;
            }
            closed = true;
            removeAbortListener();
            res.destroy();
          },
        });

        if (!settled) {
          settled = true;
          resolve(new Response(bodyStream, { status: statusCode, headers: webHeaders }));
        }
      });

      req.on('socket', (socket) => {
        socket.setKeepAlive(true, 15000);
      });

      const onAbort = (): void => {
        const abortErr = signal === null ? new Error('The operation was aborted') : createAbortError(signal);
        req.destroy(abortErr);
        finishReject(abortErr);
      };

      if (signal !== null) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('error', (err) => {
        finishReject(err);
      });

      if (bodyBuffer !== null) {
        req.write(bodyBuffer);
      }
      req.end();
    });
  };

  return pinnedFetch;
}
