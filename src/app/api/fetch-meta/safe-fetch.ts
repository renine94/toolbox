import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 3 * 1024 * 1024;

export class BlockedUrlError extends Error {
  constructor() {
    super("URL is not allowed");
    this.name = "BlockedUrlError";
  }
}

// 사설/루프백/링크로컬/예약 IPv4 대역
const blockedV4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedV4.addSubnet(net, prefix, "ipv4");
}

// IPv6는 글로벌 유니캐스트만 허용하고, 그 안의 터널링/문서용 대역은 제외
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
blockedV6.addSubnet("2001::", 23, "ipv6");
blockedV6.addSubnet("2001:db8::", 32, "ipv6");
blockedV6.addSubnet("2002::", 16, "ipv6");
blockedV6.addSubnet("3fff::", 20, "ipv6");

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blockedV4.check(address, "ipv4");
    case 6:
      return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
    default:
      return false;
  }
}

// 소켓이 실제로 연결할 주소를 검사하므로 DNS 리바인딩으로 우회할 수 없음
const safeLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(new BlockedUrlError(), "", 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

function assertAllowedUrl(url: URL) {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError();
  // 기본 포트(80/443)만 허용
  if (url.port && url.port !== "80" && url.port !== "443") throw new BlockedUrlError();
  // IP 리터럴은 lookup을 거치지 않으므로 직접 검사
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) throw new BlockedUrlError();
}

function request(url: URL, headers: Record<string, string>, signal: AbortSignal) {
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    client
      .get(url, { headers, signal, lookup: safeLookup, agent: false }, resolve)
      .on("error", reject);
  });
}

async function readBody(res: http.IncomingMessage): Promise<string> {
  const encoding = (res.headers["content-encoding"] || "").toLowerCase();
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? zlib.createGunzip()
      : encoding === "deflate"
        ? zlib.createInflate()
        : encoding === "br"
          ? zlib.createBrotliDecompress()
          : null;

  let stream: Readable = res;
  if (decoder) {
    res.on("error", (err) => decoder.destroy(err));
    stream = res.pipe(decoder);
  }

  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(chunk);
      size += chunk.length;
      // 메타 태그는 문서 앞부분에 있으므로 초과분은 버림
      if (size >= MAX_BODY_BYTES) break;
    }
  } finally {
    res.destroy();
  }
  return Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString("utf8");
}

export interface SafeFetchResult {
  status: number;
  contentType: string;
  text: () => Promise<string>;
  discard: () => void;
}

/** 공개 인터넷 주소로만 연결하는 GET 요청. 리다이렉트도 매번 다시 검사한다. */
export async function safeFetch(
  target: URL,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<SafeFetchResult> {
  let url = target;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    assertAllowedUrl(url);
    const res = await request(url, headers, signal);
    const status = res.statusCode ?? 0;

    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.destroy();
      url = new URL(res.headers.location, url);
      continue;
    }
    return {
      status,
      contentType: res.headers["content-type"] || "",
      text: () => readBody(res),
      discard: () => res.destroy(),
    };
  }
  throw new Error("Too many redirects");
}
