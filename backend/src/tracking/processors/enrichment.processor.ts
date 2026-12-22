import { Processor, Process } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import * as geoip from 'geoip-lite';
import { Job } from 'bull';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { VisitorSession, VisitorSessionDocument } from '../../common/schemas/visitor-session.schema';
import { EnrichmentService } from '../../enrichment/enrichment.service';
import { SitesService } from '../../sites/sites.service';

/**
 * Enrichment Processor
 * 
 * Background job processor for enriching visitor sessions with geo and org data.
 * Runs asynchronously to avoid blocking the ingestion pipeline.
 */
@Processor('enrichment')
export class EnrichmentProcessor {
  private readonly logger = new Logger(EnrichmentProcessor.name);

  constructor(
    @InjectModel(VisitorSession.name)
    private visitorSessionModel: Model<VisitorSessionDocument>,
    private enrichmentService: EnrichmentService,
    private sitesService: SitesService,
  ) { }

  @Process()
  async handleEnrichment(job: Job<{ sessionId: string; ipAddress: string }>) {
    const { sessionId, ipAddress } = job.data;

    try {
      const session = await this.visitorSessionModel.findById(sessionId);
      if (!session) {
        this.logger.warn(`Session ${sessionId} not found for enrichment`);
        return;
      }

      // Enforce site settings before performing GeoIP or external IP enrichment
      try {
        const site = await this.sitesService.getSiteBySiteId(session.siteId);
        if (!site || site.isDeleted || !site.isActive || site.settings?.enableTracking === false || site.settings?.enableGeoLocation === false) {
          this.logger.log(`Skipping enrichment for session ${sessionId} (disabled by site settings)`);
          return;
        }
      } catch (e) {
        this.logger.warn(`Skipping enrichment for session ${sessionId}: unable to load site ${session.siteId}`);
        return;
      }

      // 1. Fast local GeoIP lookup (geoip-lite)
      const geo = geoip.lookup(ipAddress);
      if (geo) {
        session.geo = {
          country: geo.country,
          region: geo.region,
          city: geo.city,
          lat: geo.ll ? geo.ll[0] : 0,
          lng: geo.ll ? geo.ll[1] : 0,
          timezone: geo.timezone,
        };
      }

      // 2. Enhanced enrichment (Organization, ASN, etc.) via external service
      // This may also refine the Geo data if the external service is more accurate
      const enrichment = await this.enrichmentService.enrichIP(ipAddress);

      if (enrichment) {
        // Update/Refine session with external geo data
        if (enrichment.geo) {
          session.geo = { ...session.geo, ...enrichment.geo };
        }
        if (enrichment.flags) {
          session.flags = enrichment.flags;
        }

        // If organization detected, store organization name
        // Account linking will be handled by a separate background job
        if (enrichment.organization) {
          session.organizationName = enrichment.organization;
        }
      } else {
        this.logger.warn(`External enrichment failed for session ${sessionId}, using local GeoIP only.`);
      }

      await session.save();
      this.logger.log(`Enriched session ${sessionId}`);
    } catch (error) {
      this.logger.error(`Error enriching session ${sessionId}:`, error.message);
      throw error; // Retry job
    }
  }
}
