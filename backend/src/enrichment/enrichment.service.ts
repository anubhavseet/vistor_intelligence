import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { normalizeIP, isPrivateOrReservedIP } from '../common/utils/ip.util';

export interface EnrichmentResult {
  geo?: {
    country?: string;
    region?: string;
    city?: string;
    lat?: number;
    lng?: number;
    timezone?: string;
  };
  organization?: string;
  domain?: string;
  flags?: {
    isVPN?: boolean;
    isMobile?: boolean;
    isDataCenter?: boolean;
    isProxy?: boolean;
  };
}

interface CacheEntry {
  data: EnrichmentResult;
  expiresAt: number;
}

/**
 * Enrichment Service
 *
 * Resolves public IP addresses to:
 * - Geographic location (ISO country code, region, city, coordinates, timezone)
 * - Organization/company/ISP and domain
 * - Flags (VPN, mobile, data center, proxy)
 *
 * Provider chain: ipinfo.io (if IPINFO_TOKEN set) -> ipwho.is (HTTPS, includes domain) -> ip-api.com (fallback).
 * Designed to fail gracefully - never blocks the ingestion pipeline.
 */
@Injectable()
export class EnrichmentService {
  private readonly logger = new Logger(EnrichmentService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly cacheTtlMs = 24 * 60 * 60 * 1000;
  private readonly maxCacheSize = 10000;

  constructor(
    private configService: ConfigService,
    private httpService: HttpService,
  ) {}

  /**
   * Enrich IP address with geo and organization data.
   * Returns null if IP is private/invalid or enrichment fails (non-blocking).
   */
  async enrichIP(rawIp: string): Promise<EnrichmentResult | null> {
    const ip = normalizeIP(rawIp);
    if (!ip || isPrivateOrReservedIP(ip)) {
      this.logger.debug(`Skipping external enrichment for non-public IP: ${rawIp}`);
      return null;
    }

    try {
      // Check TTL cache first
      const cached = this.cache.get(ip);
      if (cached) {
        if (cached.expiresAt > Date.now()) {
          return cached.data;
        }
        this.cache.delete(ip);
      }

      let result: EnrichmentResult | null = null;

      // 1. ipinfo.io (when API token is configured)
      const ipinfoToken = this.configService.get<string>('IPINFO_TOKEN');
      if (ipinfoToken) {
        try {
          const response = await firstValueFrom(
            this.httpService.get(`https://ipinfo.io/${encodeURIComponent(ip)}/json?token=${encodeURIComponent(ipinfoToken)}`, {
              timeout: 4000,
            }),
          );
          const data = response.data;
          if (data && !data.bogon && !data.error) {
            let lat: number | undefined;
            let lng: number | undefined;
            if (typeof data.loc === 'string' && data.loc.includes(',')) {
              const [parsedLat, parsedLng] = data.loc.split(',').map(Number);
              if (Number.isFinite(parsedLat) && Number.isFinite(parsedLng)) {
                lat = parsedLat;
                lng = parsedLng;
              }
            }

            const orgRaw = data.company?.name || data.org || data.asn?.name || undefined;
            const domain = data.company?.domain || data.asn?.domain || this.extractDomain(orgRaw);

            result = {
              geo: {
                ...(data.country ? { country: String(data.country).toUpperCase() } : {}),
                ...(data.region ? { region: String(data.region) } : {}),
                ...(data.city ? { city: String(data.city) } : {}),
                ...(lat !== undefined ? { lat } : {}),
                ...(lng !== undefined ? { lng } : {}),
                ...(data.timezone ? { timezone: String(data.timezone) } : {}),
              },
              organization: this.cleanOrganizationName(orgRaw),
              domain,
              flags: {
                isVPN: Boolean(data.privacy?.vpn),
                isMobile: Boolean(data.privacy?.mobile),
                isDataCenter: Boolean(data.privacy?.hosting),
                isProxy: Boolean(data.privacy?.proxy),
              },
            };
          }
        } catch (e: any) {
          this.logger.warn(`ipinfo.io failed for ${ip}: ${e?.message || e}, falling back`);
        }
      }

      // 2. ipwho.is (HTTPS, no API key required, returns ISO country_code & connection.domain)
      if (!result) {
        try {
          const response = await firstValueFrom(
            this.httpService.get(`https://ipwho.is/${encodeURIComponent(ip)}`, {
              timeout: 4000,
            }),
          );
          const data = response.data;
          if (data && data.success === true) {
            const orgRaw = data.connection?.org || data.connection?.isp || undefined;
            const domain = data.connection?.domain || this.extractDomain(orgRaw);
            const isHosting = data.connection?.type === 'hosting';

            result = {
              geo: {
                ...(data.country_code ? { country: String(data.country_code).toUpperCase() } : {}),
                ...(data.region ? { region: String(data.region) } : {}),
                ...(data.city ? { city: String(data.city) } : {}),
                ...(Number.isFinite(data.latitude) ? { lat: data.latitude } : {}),
                ...(Number.isFinite(data.longitude) ? { lng: data.longitude } : {}),
                ...(data.timezone?.id ? { timezone: String(data.timezone.id) } : {}),
              },
              organization: this.cleanOrganizationName(orgRaw),
              domain: domain ? String(domain).toLowerCase() : undefined,
              flags: {
                isVPN: false,
                isMobile: data.connection?.type === 'mobile',
                isDataCenter: isHosting,
                isProxy: false,
              },
            };
          } else if (data?.message) {
            this.logger.warn(`ipwho.is lookup failed for ${ip}: ${data.message}`);
          }
        } catch (e: any) {
          this.logger.warn(`ipwho.is failed for ${ip}: ${e?.message || e}, falling back to ip-api.com`);
        }
      }

      // 3. Fallback to ip-api.com (free HTTP tier)
      if (!result) {
        try {
          const response = await firstValueFrom(
            this.httpService.get(
              `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,country,countryCode,regionName,city,lat,lon,timezone,isp,org,as,mobile,proxy,hosting`,
              { timeout: 4000 },
            ),
          );
          const data = response.data;
          if (data && data.status === 'success') {
            const orgRaw = data.org || data.isp || data.as || undefined;
            const country = data.countryCode || data.country;

            result = {
              geo: {
                ...(country ? { country: String(country).toUpperCase() } : {}),
                ...(data.regionName ? { region: String(data.regionName) } : {}),
                ...(data.city ? { city: String(data.city) } : {}),
                ...(Number.isFinite(data.lat) ? { lat: data.lat } : {}),
                ...(Number.isFinite(data.lon) ? { lng: data.lon } : {}),
                ...(data.timezone ? { timezone: String(data.timezone) } : {}),
              },
              organization: this.cleanOrganizationName(orgRaw),
              domain: this.extractDomain(orgRaw),
              flags: {
                isVPN: data.proxy === true,
                isMobile: data.mobile === true,
                isDataCenter: data.hosting === true,
                isProxy: data.proxy === true,
              },
            };
          } else {
            this.logger.warn(`ip-api.com lookup failed for ${ip}: ${data?.message || 'unknown'}`);
          }
        } catch (e: any) {
          this.logger.warn(`ip-api.com failed for ${ip}: ${e?.message || e}`);
        }
      }

      if (!result) {
        return null;
      }

      // Evict oldest entry if cache is full
      if (this.cache.size >= this.maxCacheSize) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey !== undefined) {
          this.cache.delete(oldestKey);
        }
      }
      this.cache.set(ip, { data: result, expiresAt: Date.now() + this.cacheTtlMs });

      return result;
    } catch (error: any) {
      this.logger.error(`Enrichment error for IP ${ip}: ${error?.message || error}`);
      return null;
    }
  }

  /**
   * Strip leading ASN prefix like "AS15169 Google LLC" -> "Google LLC".
   */
  cleanOrganizationName(organization?: string): string | undefined {
    if (!organization || typeof organization !== 'string') return undefined;
    const cleaned = organization.replace(/^AS\d+\s+/i, '').trim();
    return cleaned || undefined;
  }

  /**
   * Extract domain from organization string when present (e.g. "acme.com").
   */
  extractDomain(organization?: string): string | undefined {
    if (!organization || typeof organization !== 'string') return undefined;

    const match = organization.match(/([a-zA-Z0-9-]+\.[a-zA-Z]{2,})/);
    return match ? match[1].toLowerCase() : undefined;
  }
}
