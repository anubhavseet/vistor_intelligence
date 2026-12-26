import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { VisitorSession, VisitorSessionDocument } from '../common/schemas/visitor-session.schema';
import { PageEvent, PageEventDocument } from '../common/schemas/page-event.schema';
import { hashIP, generateSessionId } from '../common/utils/crypto.util';
import { SitesService } from '../sites/sites.service';
import { IntentService, SignalBatch } from '../intent/intent.service';
import { SubscriptionService } from '../subscription/subscription.service';

import * as geoip from 'geoip-lite';
import { RawTrackingLog, RawTrackingLogDocument } from '../common/schemas/raw-tracking-log.schema';
import { parseUserAgent } from '../common/utils/user-agent.util';
import { normalizeIP, isPrivateOrReservedIP } from '../common/utils/ip.util';
import { EnrichmentProcessor } from './processors/enrichment.processor';

/**
 * Tracking Service
 * 
 * Handles ingestion of tracking events from client websites.
 * Privacy-compliant: IPs are hashed immediately.
 */
@Injectable()
export class TrackingService {
  private readonly logger = new Logger(TrackingService.name);
  private readonly sessionDedupWindowMs = 30 * 60 * 1000; // 30 minutes

  constructor(
    @InjectModel(VisitorSession.name)
    private visitorSessionModel: Model<VisitorSessionDocument>,
    @InjectModel(PageEvent.name)
    private pageEventModel: Model<PageEventDocument>,
    @InjectQueue('enrichment') private enrichmentQueue: Queue,
    @InjectModel(RawTrackingLog.name)
    private rawTrackingLogModel: Model<RawTrackingLogDocument>,
    private sitesService: SitesService,
    private intentService: IntentService,
    private subscriptionService: SubscriptionService,
    private enrichmentProcessor: EnrichmentProcessor,
  ) { }

  private lookupLocalGeo(rawIp?: string) {
    const ip = normalizeIP(rawIp);
    if (!ip || isPrivateOrReservedIP(ip)) return undefined;
    const geo = geoip.lookup(ip);
    if (!geo) return undefined;
    return {
      country: geo.country ? String(geo.country).toUpperCase() : undefined,
      region: geo.region || undefined,
      city: geo.city || undefined,
      lat: Array.isArray(geo.ll) ? geo.ll[0] : undefined,
      lng: Array.isArray(geo.ll) ? geo.ll[1] : undefined,
      timezone: geo.timezone || undefined,
      source: 'ip' as const,
    };
  }

  private resolveBrowserName(uaBrowser: string, metadata?: any): string {
    if (metadata?.browser && typeof metadata.browser === 'string' && metadata.browser.trim()) {
      return metadata.browser.trim();
    }
    if (metadata?.renderer === 'Brave') {
      return 'Brave';
    }
    return uaBrowser;
  }

  private async findRecentMatchingSession(
    siteId: string,
    normalizedIp: string,
    ipHash: string,
    userAgent?: string,
    resolvedBrowser?: string,
    metadata?: any,
  ) {
    // If the browser can persist localStorage/cookies and explicitly started a new session,
    // do NOT merge it into another browser/profile (e.g. Chrome vs Brave on the same machine).
    if (metadata?.storagePersistent === true && metadata?.isNewBrowserSession === true) {
      return null;
    }
    if (!userAgent || isPrivateOrReservedIP(normalizedIp)) return null;
    const cutoff = new Date(Date.now() - this.sessionDedupWindowMs);
    const query: any = {
      siteId,
      ipHash,
      userAgent,
      isActive: true,
      lastActivityAt: { $gte: cutoff },
    };
    if (resolvedBrowser && resolvedBrowser !== 'Unknown') {
      query.browser = resolvedBrowser;
    }
    if (metadata?.renderer && metadata.renderer !== 'unknown') {
      query['deviceFingerprint.renderer'] = metadata.renderer;
    }
    return this.visitorSessionModel
      .findOne(query)
      .sort({ lastActivityAt: -1 });
  }

  private async enqueueEnrichment(sessionObjectId: string, rawIp?: string): Promise<void> {
    const ip = normalizeIP(rawIp);
    if (!ip || isPrivateOrReservedIP(ip)) return;
    try {
      await this.enrichmentQueue.add({
        sessionId: sessionObjectId,
        ipAddress: ip,
      });
    } catch (err: any) {
      this.logger.warn(
        `Enrichment queue unavailable for session ${sessionObjectId}, running inline fallback: ${err?.message || err}`,
      );
      void this.enrichmentProcessor.enrichSessionById(sessionObjectId, ip).catch((fallbackErr) => {
        this.logger.error(`Inline enrichment fallback failed for ${sessionObjectId}: ${fallbackErr?.message || fallbackErr}`);
      });
    }
  }

  /**
   * Process a batch of signals from the tracker
   */
  async processSignalBatch(
    siteId: string,
    apiKey: string,
    data: {
      userId?: string;
      sessionId: string;

      signals: SignalBatch;
      timestamp: number;
      ipAddress?: string;
      userAgent?: string;
      metadata?: any;
    },
  ) {
    // 1. Validate API key
    // const isValid = await this.sitesService.validateApiKey(siteId, apiKey);
    // if (!isValid) {
    //   throw new BadRequestException('Invalid API key');
    // }

    // Enforce site status & tracking settings
    const site = await this.sitesService.getSiteBySiteId(siteId);
    if (!site || site.isDeleted || !site.isActive || site.settings?.enableTracking === false) {
      return {
        intent_category: 'Bouncer',
        current_score: 0,
        suggested_action: null,
        ui_payload: null
      };
    }

    const enableGeoLocation = site.settings?.enableGeoLocation !== false;
    const enableBehaviorTracking = site.settings?.enableBehaviorTracking !== false;
    const isUiInjectionEnabled = site.settings?.isUiInjectionEnabled !== false;

    const effectiveSignals: SignalBatch = enableBehaviorTracking
      ? data.signals
      : {
          ...data.signals,
          dwell_time: {},
          scroll_velocity: 0,
          scroll_depth: 0,
          hesitation_event: false,
          rage_clicks: 0,
          copy_text: [],
          text_selections: [],
          dead_clicks: [],
          interactions: {},
          forms: {},
          mouse_trace: [],
        };
    if (!enableGeoLocation && effectiveSignals.geolocation) {
      delete effectiveSignals.geolocation;
    }

    // 2. Get or Create Session (with same-browser active-session deduplication)
    const incomingNormalizedIp = normalizeIP(data.ipAddress) || '0.0.0.0';
    const incomingIpHash = hashIP(incomingNormalizedIp);
    const incomingUaInfo = parseUserAgent(data.userAgent || '');
    const incomingBrowser = this.resolveBrowserName(incomingUaInfo.browser, data.metadata);
    let session = await this.visitorSessionModel.findOne({ sessionId: data.sessionId, siteId });
    if (!session) {
      session = await this.findRecentMatchingSession(
        siteId,
        incomingNormalizedIp,
        incomingIpHash,
        data.userAgent,
        incomingBrowser,
        data.metadata,
      );
    }
    const effectiveSessionId = session ? session.sessionId : data.sessionId;

    // Validate Timezone (Proxy Detection)
    // If browser timezone (metadata) differs from IP timezone (geo), it's likely a VPN/Proxy.
    let isLikelyVPN = false;
    if (enableGeoLocation && data.metadata && data.metadata.timezone && session && session.geo && session.geo.timezone) {
      // Simple string check (e.g., 'America/New_York' vs 'Asia/Kolkata')
      // Ideally we check offsets, but string mismatch is a strong indicator of travel or VPN
      if (data.metadata.timezone !== session.geo.timezone) {
        isLikelyVPN = true;
      }
    }

    if (!session) {
      // Feature Limit Check
      // We must check if the site owner has exceeded their sessions bandwidth
      const limitCheck = await this.subscriptionService.checkFeatureLimit(site.userId.toString(), 'maxSessionsPerMonth');

      if (!limitCheck.allowed) {
        // Limit reached: Still log raw data for compliance, but discard actionable session data
        try {
          await this.rawTrackingLogModel.create({
            siteId,
            sessionId: data.sessionId,
            url: effectiveSignals.url || '',
            timestamp: new Date(),
            raw_signals: effectiveSignals,
            ipHash: hashIP(data.ipAddress || '0.0.0.0'),
            userAgent: data.userAgent
          });
        } catch (e) {
          this.logger.error(`Failed to log raw signals for session ${data.sessionId}`, e);
        }

        // Return a dummy intent score so the tracker payload doesn't crash on the frontend
        return {
          intent_category: 'Bouncer',
          current_score: 0,
          suggested_action: null,
          ui_payload: null
        };
      }

      await this.subscriptionService.incrementUsage(site.userId.toString(), 'sessionsTracked');

      const normalizedIp = normalizeIP(data.ipAddress) || '0.0.0.0';
      const ipHash = hashIP(normalizedIp);
      const uaInfo = parseUserAgent(data.userAgent || '');
      const initialGeo = enableGeoLocation ? this.lookupLocalGeo(normalizedIp) : undefined;

      session = await this.visitorSessionModel.create({
        sessionId: data.sessionId,
        siteId,
        ipHash,
        userAgent: data.userAgent,
        deviceType: uaInfo.deviceType,
        browser: incomingBrowser,
        os: uaInfo.os,
        geo: initialGeo,
        deviceFingerprint: data.metadata ? {
          renderer: data.metadata.renderer,
          hardwareConcurrency: data.metadata.hardwareConcurrency,
          deviceMemory: data.metadata.deviceMemory
        } : undefined,
        startedAt: new Date(),
        isActive: true,
        lastActivityAt: new Date(),
        intentScore: 40, // Start as Researcher/Scanner baseline
        intentCategory: 'Bouncer',
        totalPageViews: 0,
        pagesVisited: []
      });

      // Queue enrichment job only if geo-location enrichment is enabled
      if (enableGeoLocation) {
        await this.enqueueEnrichment(session._id.toString(), normalizedIp);
      }
    } else {
      // Backfill missing UA / browser / OS / deviceType (and correct Brave reported as Chrome)
      if (data.userAgent && (!session.userAgent || !session.browser || session.browser === 'Unknown' || !session.os || session.os === 'Unknown' || (incomingBrowser === 'Brave' && session.browser === 'Chrome'))) {
        const uaInfo = parseUserAgent(data.userAgent);
        if (!session.userAgent) session.userAgent = data.userAgent;
        if (!session.deviceType || session.deviceType === 'Unknown') session.deviceType = uaInfo.deviceType;
        if (!session.browser || session.browser === 'Unknown' || (incomingBrowser === 'Brave' && session.browser === 'Chrome')) {
          session.browser = incomingBrowser;
        }
        if (!session.os || session.os === 'Unknown') session.os = uaInfo.os;
      }

      // Backfill missing geo/organization for existing sessions when we now have a public IP
      const normalizedIp = normalizeIP(data.ipAddress);
      if (enableGeoLocation && normalizedIp && !isPrivateOrReservedIP(normalizedIp)) {
        const missingGeo = !session.geo || (!session.geo.country && typeof session.geo.lat !== 'number');
        const missingOrg = !session.organizationName;
        if (missingGeo || missingOrg) {
          if (missingGeo) {
            const localGeo = this.lookupLocalGeo(normalizedIp);
            if (localGeo) {
              session.geo = localGeo;
              session.markModified('geo');
            }
          }
          await this.enqueueEnrichment(session._id.toString(), normalizedIp);
        }
      }
    }

    // High-Accuracy Geolocation Overwrite
    if (enableGeoLocation) {
      if (
        effectiveSignals.geolocation &&
        typeof effectiveSignals.geolocation.lat === 'number' &&
        typeof effectiveSignals.geolocation.lng === 'number'
      ) {
        if (!session.geo) session.geo = {};
        session.geo.lat = effectiveSignals.geolocation.lat;
        session.geo.lng = effectiveSignals.geolocation.lng;
        session.geo.accuracy = effectiveSignals.geolocation.accuracy;
        session.geo.source = 'gps';
        session.markModified('geo');
      } else if (session.geo && typeof session.geo.lat === 'number' && !session.geo.source) {
        session.geo.source = 'ip';
        session.markModified('geo');
      }
    }

    // Raw Data Retention (Data Lake)
    try {
      await this.rawTrackingLogModel.create({
        siteId,
        sessionId: effectiveSessionId,
        url: effectiveSignals.url || '',
        timestamp: new Date(),
        raw_signals: effectiveSignals,
        ipHash: incomingIpHash,
        userAgent: data.userAgent
      });
    } catch (e) {
      this.logger.error(`Failed to log raw signals for session ${effectiveSessionId}`, e);
    }

    // 3. Calculate Score & AI Analysis
    const currentScore = session.intentScore;
    const intentResult = await this.intentService.analyzeAndGetUi(currentScore, effectiveSignals, siteId);

    // 4. Update Session
    session.intentScore = intentResult.score;
    session.intentCategory = intentResult.category;
    session.lastActivityAt = new Date();

    // Update Pages Visited & Page Views
    if (effectiveSignals.url) {
      if (!session.pagesVisited.includes(effectiveSignals.url)) {
        session.pagesVisited.push(effectiveSignals.url);
      }
    }

    // Check for explicit page_view events to increment count
    if (effectiveSignals.events && effectiveSignals.events.some(e => e.type === 'page_view')) {
      session.totalPageViews = (session.totalPageViews || 0) + 1;
    } else if (session.totalPageViews === 0 && effectiveSignals.url) {
      // Fallback for initial/legacy sessions
      session.totalPageViews = 1;
    }

    // Update Session Metrics (Time & Scroll)
    if (enableBehaviorTracking) {
      const dwellValues = Object.values(effectiveSignals.dwell_time || {}) as number[];
      const batchWallClockSeconds = dwellValues.length > 0 ? Math.max(...dwellValues) : 0;
      session.totalTimeSpent = (session.totalTimeSpent || 0) + batchWallClockSeconds;

      if (effectiveSignals.scroll_depth) {
        session.maxScrollDepth = Math.max(session.maxScrollDepth || 0, effectiveSignals.scroll_depth);
      }
    }

    // Update referrer if not set
    if (!session.referrer && effectiveSignals.referrer) {
      session.referrer = effectiveSignals.referrer;
    }

    // Update VPN Flag based on Timezone Mismatch
    if (isLikelyVPN) {
      if (!session.flags) session.flags = {};
      session.flags.isVPN = true; // Flag as suspicious/VPN
    }

    // Parse UTM Parameters if not set
    if (effectiveSignals.url && (!session.utmParams || session.utmParams.length === 0)) {
      try {
        const urlObj = new URL(effectiveSignals.url.startsWith('http') ? effectiveSignals.url : `http://${effectiveSignals.url}`);
        const params: string[] = [];
        urlObj.searchParams.forEach((value, key) => {
          if (key.startsWith('utm_')) {
            params.push(`${key}=${value}`);
          }
        });
        if (params.length > 0) {
          session.utmParams = params;
        }
      } catch (e) {
        // ignore invalid URL
      }
    }

    await session.save();

    // 5. Populate PageEvents
    const eventsToSave = [];

    // Custom Events (only keep page_view when behavior tracking is disabled)
    if (effectiveSignals.events) {
      for (const evt of effectiveSignals.events) {
        if (!enableBehaviorTracking && evt.type !== 'page_view' && evt.type !== 'pageview') {
          continue;
        }
        eventsToSave.push({
          sessionId: effectiveSessionId,
          siteId,
          pageUrl: effectiveSignals.url || '',
          eventType: evt.type,
          timestamp: new Date(evt.timestamp || Date.now()),
          metadata: (evt as any).payload || {}
        });
      }
    }

    // Top Interactions (Clicks)
    if (enableBehaviorTracking && effectiveSignals.interactions) {
      for (const [selector, interaction] of Object.entries(effectiveSignals.interactions)) {
        if (interaction.clicks > 0) {
          eventsToSave.push({
            sessionId: effectiveSessionId,
            siteId,
            pageUrl: effectiveSignals.url || '',
            eventType: 'click', // Standardized click event
            timestamp: new Date(interaction.last_timestamp || Date.now()),
            metadata: {
              selector,
              count: interaction.clicks
            }
          });
        }
      }
    }

    if (eventsToSave.length > 0) {
      try {
        await this.pageEventModel.insertMany(eventsToSave);
      } catch (e) {
        this.logger.error(`Failed to save page events for session ${effectiveSessionId}`, e);
      }
    }

    // 5. Return Action & AI Payload
    return {
      sessionId: effectiveSessionId,
      intent_category: intentResult.category,
      current_score: intentResult.score,
      suggested_action: intentResult.suggestedAction,
      ui_payload: isUiInjectionEnabled ? (intentResult.uiPayload || null) : null
    };
  }


  /**
   * Ingest a tracking event (Legacy / Single Event Support)
   */
  async ingestEvent(
    siteId: string,
    apiKey: string,
    event: {
      sessionId?: string;
      eventType: 'session_start' | 'page_view' | 'scroll' | 'click' | 'session_end';
      pageUrl?: string;
      referrer?: string;
      utmParams?: Record<string, string>;
      userAgent?: string;
      ipAddress: string;
      metadata?: any;
    },
  ): Promise<{ sessionId: string }> {
    // Validate API key
    // const isValid = await this.sitesService.validateApiKey(siteId, apiKey);
    // if (!isValid) {
    //   throw new BadRequestException('Invalid API key');
    // }

    const site = await this.sitesService.getSiteBySiteId(siteId);
    if (!site || site.isDeleted || !site.isActive || site.settings?.enableTracking === false) {
      return { sessionId: event.sessionId || '' };
    }
    const enableGeoLocation = site.settings?.enableGeoLocation !== false;
    const enableBehaviorTracking = site.settings?.enableBehaviorTracking !== false;

    const normalizedIp = normalizeIP(event.ipAddress) || '0.0.0.0';
    const ipHash = hashIP(normalizedIp);
    const uaInfo = parseUserAgent(event.userAgent || '');
    const resolvedBrowser = this.resolveBrowserName(uaInfo.browser, event.metadata);
    let sessionId = event.sessionId;
    if (!sessionId || event.eventType === 'session_start') {
      sessionId = generateSessionId();
    }

    let session = await this.visitorSessionModel.findOne({ sessionId, siteId });
    if (!session && event.eventType !== 'session_end') {
      session = await this.findRecentMatchingSession(
        siteId,
        normalizedIp,
        ipHash,
        event.userAgent,
        resolvedBrowser,
        event.metadata,
      );
      if (session) {
        sessionId = session.sessionId;
      }
    }

    if (!session) {
      // Feature Limit Check
      const limitCheck = await this.subscriptionService.checkFeatureLimit(site.userId.toString(), 'maxSessionsPerMonth');

      if (!limitCheck.allowed) {
        // Limit reached: refuse to create session silently
        return { sessionId };
      }

      await this.subscriptionService.incrementUsage(site.userId.toString(), 'sessionsTracked');

      const initialGeo = enableGeoLocation ? this.lookupLocalGeo(normalizedIp) : undefined;

      session = await this.visitorSessionModel.create({
        sessionId,
        siteId,
        ipHash,
        userAgent: event.userAgent,
        deviceType: uaInfo.deviceType,
        browser: resolvedBrowser,
        os: uaInfo.os,
        geo: initialGeo,
        deviceFingerprint: event.metadata ? {
          renderer: event.metadata.renderer,
          hardwareConcurrency: event.metadata.hardwareConcurrency,
          deviceMemory: event.metadata.deviceMemory
        } : undefined,
        referrer: event.referrer,
        utmParams: event.utmParams ? Object.entries(event.utmParams).map(([k, v]) => `${k}=${v}`) : [],
        startedAt: new Date(),
        isActive: true,
        lastActivityAt: new Date(),
      });
      if (enableGeoLocation) {
        await this.enqueueEnrichment(session._id.toString(), normalizedIp);
      }
    } else {
      session.lastActivityAt = new Date();
      if (event.userAgent && (!session.userAgent || !session.browser || session.browser === 'Unknown' || !session.os || session.os === 'Unknown' || (resolvedBrowser === 'Brave' && session.browser === 'Chrome'))) {
        if (!session.userAgent) session.userAgent = event.userAgent;
        if (!session.deviceType || session.deviceType === 'Unknown') session.deviceType = uaInfo.deviceType;
        if (!session.browser || session.browser === 'Unknown' || (resolvedBrowser === 'Brave' && session.browser === 'Chrome')) {
          session.browser = resolvedBrowser;
        }
        if (!session.os || session.os === 'Unknown') session.os = uaInfo.os;
      }
      if (enableGeoLocation && !isPrivateOrReservedIP(normalizedIp)) {
        const missingGeo = !session.geo || (!session.geo.country && typeof session.geo.lat !== 'number');
        if (missingGeo || !session.organizationName) {
          if (missingGeo) {
            const localGeo = this.lookupLocalGeo(normalizedIp);
            if (localGeo) {
              session.geo = localGeo;
              session.markModified('geo');
            }
          }
          await this.enqueueEnrichment(session._id.toString(), normalizedIp);
        }
      }
      if (event.eventType === 'session_end') {
        session.endedAt = new Date();
        session.isActive = false;
      }
      await session.save();
    }

    const allowedEventTypes = enableBehaviorTracking
      ? ['page_view', 'scroll', 'click']
      : ['page_view'];

    if (event.pageUrl && allowedEventTypes.includes(event.eventType)) {
      await this.pageEventModel.create({
        sessionId,
        siteId,
        pageUrl: event.pageUrl,
        eventType: event.eventType,
        timestamp: new Date(),
        metadata: event.metadata || {},
      });
      if (event.eventType === 'page_view') {
        session.totalPageViews += 1;
        if (!session.pagesVisited.includes(event.pageUrl)) {
          session.pagesVisited.push(event.pageUrl);
        }
      }
      await session.save();
    }

    return { sessionId };
  }

  async getLiveSessions(siteId: string, limit: number = 250): Promise<VisitorSession[]> {
    return this.visitorSessionModel
      .find({ siteId, isActive: true })
      .sort({ lastActivityAt: -1 })
      .limit(limit)
      .exec();
  }

  async getSessionsInRange(
    siteId: string,
    startDate: Date,
    endDate: Date,
  ): Promise<VisitorSession[]> {
    return this.visitorSessionModel
      .find({
        siteId,
        startedAt: { $gte: startDate, $lte: endDate },
      })
      .sort({ startedAt: -1 })
      .exec();
  }

  async getSiteConfig(siteId: string) {
    const site = await this.sitesService.getSiteBySiteId(siteId);
    return {
      settings: site.settings,
      allowedDomains: site.allowedDomains,
      isActive: site.isActive
    };
  }
}
