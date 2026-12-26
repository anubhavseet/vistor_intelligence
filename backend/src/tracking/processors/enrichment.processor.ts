import { Processor, Process } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import * as geoip from 'geoip-lite';
import { Job } from 'bull';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { VisitorSession, VisitorSessionDocument } from '../../common/schemas/visitor-session.schema';
import { EnrichmentService } from '../../enrichment/enrichment.service';
import { SitesService } from '../../sites/sites.service';
import { AccountsService } from '../../accounts/accounts.service';
import { normalizeIP, isPrivateOrReservedIP } from '../../common/utils/ip.util';

/**
 * Enrichment Processor
 *
 * Background job processor for enriching visitor sessions with geo and org data.
 * Also links sessions with detected organizations to Account records immediately.
 */
@Processor('enrichment')
export class EnrichmentProcessor {
  private readonly logger = new Logger(EnrichmentProcessor.name);

  constructor(
    @InjectModel(VisitorSession.name)
    private visitorSessionModel: Model<VisitorSessionDocument>,
    private enrichmentService: EnrichmentService,
    private sitesService: SitesService,
    private accountsService: AccountsService,
  ) {}

  @Process()
  async handleEnrichment(job: Job<{ sessionId: string; ipAddress: string }>) {
    const { sessionId, ipAddress } = job.data;
    await this.enrichSessionById(sessionId, ipAddress);
  }

  /**
   * Enrich a VisitorSession document by MongoDB _id with local GeoIP, external IP
   * intelligence (country, region, city, coords, timezone, org, domain, flags),
   * and immediate account linking.
   * Safe to invoke both from the Bull worker and as an inline non-blocking fallback.
   */
  async enrichSessionById(sessionId: string, rawIpAddress: string): Promise<void> {
    try {
      const session = await this.visitorSessionModel.findById(sessionId);
      if (!session) {
        this.logger.warn(`Session ${sessionId} not found for enrichment`);
        return;
      }

      // Enforce site settings before performing GeoIP or external IP enrichment
      try {
        const site = await this.sitesService.getSiteBySiteId(session.siteId);
        if (
          !site ||
          site.isDeleted ||
          !site.isActive ||
          site.settings?.enableTracking === false ||
          site.settings?.enableGeoLocation === false
        ) {
          this.logger.log(`Skipping enrichment for session ${sessionId} (disabled by site settings)`);
          return;
        }
      } catch (e) {
        this.logger.warn(`Skipping enrichment for session ${sessionId}: unable to load site ${session.siteId}`);
        return;
      }

      const ipAddress = normalizeIP(rawIpAddress);
      if (!ipAddress || isPrivateOrReservedIP(ipAddress)) {
        this.logger.debug(
          `Skipping GeoIP enrichment for session ${sessionId} (non-public IP: ${rawIpAddress || 'missing'})`,
        );
        return;
      }

      // Copy existing geo as a plain object (never spread Mongoose subdocument internals)
      const existingGeoDoc: any = session.geo;
      const existingGeo =
        existingGeoDoc && typeof existingGeoDoc.toObject === 'function'
          ? existingGeoDoc.toObject()
          : existingGeoDoc
            ? { ...existingGeoDoc }
            : {};

      const hasGPS = existingGeo.source === 'gps' && typeof existingGeo.lat === 'number' && typeof existingGeo.lng === 'number';
      const mergedGeo: Record<string, any> = { ...existingGeo };

      const applyGeoFields = (incoming?: Record<string, any>) => {
        if (!incoming) return;
        for (const [key, value] of Object.entries(incoming)) {
          if (value === undefined || value === null || value === '') continue;
          // Never overwrite browser GPS coordinates with less-accurate IP coordinates
          if (hasGPS && (key === 'lat' || key === 'lng' || key === 'accuracy' || key === 'source')) {
            continue;
          }
          mergedGeo[key] = value;
        }
      };

      // 1. Fast local GeoIP lookup (geoip-lite)
      const localGeo = geoip.lookup(ipAddress);
      if (localGeo) {
        applyGeoFields({
          country: localGeo.country ? String(localGeo.country).toUpperCase() : undefined,
          region: localGeo.region || undefined,
          city: localGeo.city || undefined,
          lat: Array.isArray(localGeo.ll) ? localGeo.ll[0] : undefined,
          lng: Array.isArray(localGeo.ll) ? localGeo.ll[1] : undefined,
          timezone: localGeo.timezone || undefined,
        });
      }

      // 2. Enhanced enrichment (Organization, Domain, Flags, refined Geo) via external providers
      const enrichment = await this.enrichmentService.enrichIP(ipAddress);
      if (enrichment) {
        applyGeoFields(enrichment.geo);

        if (enrichment.flags) {
          const existingFlagsDoc: any = session.flags;
          const existingFlags =
            existingFlagsDoc && typeof existingFlagsDoc.toObject === 'function'
              ? existingFlagsDoc.toObject()
              : existingFlagsDoc
                ? { ...existingFlagsDoc }
                : {};
          session.flags = {
            ...existingFlags,
            ...enrichment.flags,
            // Preserve VPN flag if browser/IP timezone mismatch already flagged it
            isVPN: Boolean(existingFlags.isVPN || enrichment.flags.isVPN),
          };
          session.markModified('flags');
        }

        if (enrichment.organization) {
          session.organizationName = enrichment.organization;
        }
      } else {
        this.logger.warn(`External enrichment returned no data for session ${sessionId} (${ipAddress}), keeping local GeoIP.`);
      }

      if (Object.keys(mergedGeo).length > 0) {
        if (!hasGPS && typeof mergedGeo.lat === 'number' && typeof mergedGeo.lng === 'number') {
          mergedGeo.source = 'ip';
        }
        session.geo = mergedGeo as any;
        session.markModified('geo');
      }

      // 3. Immediately link session to an Account when organization is identified
      if (session.organizationName && !session.accountId) {
        try {
          const domain = enrichment?.domain || this.enrichmentService.extractDomain(session.organizationName);
          const account = await this.accountsService.findOrCreateAccount(
            session.siteId,
            session.organizationName,
            domain,
            session.ipHash,
          );
          session.accountId = account.accountId;
        } catch (err: any) {
          this.logger.warn(`Failed to link session ${sessionId} to account: ${err?.message || err}`);
        }
      }

      await session.save();
      this.logger.log(
        `Enriched session ${sessionId} (ip=${ipAddress}, city=${mergedGeo.city || 'n/a'}, country=${mergedGeo.country || 'n/a'}, org=${session.organizationName || 'n/a'})`,
      );
    } catch (error: any) {
      this.logger.error(`Error enriching session ${sessionId}: ${error?.message || error}`);
      throw error; // Retry job when running in Bull
    }
  }
}
