import { isIP } from 'net';

/**
 * Normalize a raw IP string (strip IPv4-mapped IPv6 prefix, brackets, ports, whitespace).
 */
export function normalizeIP(raw?: string | string[] | null): string | null {
  if (!raw) return null;

  let value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;

  value = value.trim();
  if (!value) return null;

  // Handle comma-separated header lists (caller should usually pick first public IP)
  if (value.includes(',')) {
    value = value.split(',')[0].trim();
  }

  // Handle bracketed IPv6 with optional port: [2001:db8::1]:443
  if (value.startsWith('[')) {
    const endBracket = value.indexOf(']');
    if (endBracket !== -1) {
      value = value.slice(1, endBracket);
    }
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) {
    // Handle IPv4 with port: 1.2.3.4:54321
    value = value.split(':')[0];
  }

  // Strip IPv4-mapped IPv6 prefix: ::ffff:8.8.8.8 -> 8.8.8.8
  if (value.toLowerCase().startsWith('::ffff:')) {
    const mapped = value.slice(7);
    if (isIP(mapped) === 4) {
      value = mapped;
    }
  }

  // Strip zone index if present (e.g. fe80::1%eth0)
  const zoneIdx = value.indexOf('%');
  if (zoneIdx !== -1) {
    value = value.slice(0, zoneIdx);
  }

  return isIP(value) ? value : null;
}

/**
 * Returns true if the IP is loopback, unspecified, private, link-local, or reserved
 * (not routable on the public internet and cannot be geolocated via IP databases).
 */
export function isPrivateOrReservedIP(raw?: string | null): boolean {
  const ip = normalizeIP(raw);
  if (!ip) return true;

  const lower = ip.toLowerCase();

  // IPv6 checks
  if (lower.includes(':')) {
    if (lower === '::' || lower === '::1') return true;
    // Unique local addresses fc00::/7
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;
    // Link-local fe80::/10
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
    // Documentation / multicast
    if (lower.startsWith('2001:db8:') || lower.startsWith('ff')) return true;
    return false;
  }

  // IPv4 checks
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }

  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a >= 224) return true; // Multicast & reserved

  return false;
}

/**
 * Extract the best client IP address from an HTTP or WebSocket upgrade request.
 * Checks common proxy headers in order of reliability, prefers the first public IP
 * in X-Forwarded-For, and falls back to socket.remoteAddress.
 */
export function extractClientIP(req: any): string {
  if (!req) return '0.0.0.0';

  const headers = req.headers || {};
  const candidates: string[] = [];

  const pushCandidates = (val: any) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) pushCandidates(item);
      return;
    }
    if (typeof val === 'string') {
      for (const part of val.split(',')) {
        const trimmed = part.trim();
        if (trimmed) candidates.push(trimmed);
      }
    }
  };

  // Standard single-value reverse-proxy headers (Cloudflare, Nginx, Fly, etc.)
  pushCandidates(headers['cf-connecting-ip']);
  pushCandidates(headers['true-client-ip']);
  pushCandidates(headers['x-real-ip']);
  // Standard forwarding chain
  pushCandidates(headers['x-forwarded-for']);
  // Express req.ip (populated when trust proxy is enabled)
  pushCandidates(req.ip);
  // Direct socket address
  pushCandidates(req.socket?.remoteAddress);
  pushCandidates(req.connection?.remoteAddress);

  let firstValid: string | null = null;
  for (const candidate of candidates) {
    const normalized = normalizeIP(candidate);
    if (!normalized) continue;
    if (!firstValid) firstValid = normalized;
    if (!isPrivateOrReservedIP(normalized)) {
      return normalized;
    }
  }

  return firstValid || '0.0.0.0';
}
