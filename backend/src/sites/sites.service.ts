import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Site, SiteDocument } from '../common/schemas/site.schema';
import { QdrantService } from '../qdrant/qdrant.service';

@Injectable()
export class SitesService {
  constructor(
    @InjectModel(Site.name) private siteModel: Model<SiteDocument>,
    private qdrantService: QdrantService,
  ) { }

  async createSite(userId: string, name: string, domain?: string): Promise<Site> {
    const siteId = `site_${uuidv4()}`;
    const apiKey = `sk_${uuidv4().replace(/-/g, '')}`;

    const site = await this.siteModel.create({
      siteId,
      name,
      domain,
      userId,
      apiKey,
      allowedDomains: domain ? [domain] : [],
    });

    return site;
  }

  async getSiteBySiteId(siteId: string): Promise<Site> {
    const site = await this.siteModel.findOne({ siteId });
    if (!site) {
      throw new NotFoundException('Site not found');
    }
    return site;
  }

  async getUserSites(userId: string): Promise<Site[]> {
    return this.siteModel.find({ userId, isDeleted: { $ne: true } });
  }

  async getAllSites(): Promise<Site[]> {
    return this.siteModel.find();
  }

  async validateApiKey(siteId: string, apiKey: string): Promise<boolean> {
    const site = await this.siteModel.findOne({ siteId, apiKey });
    return !!site;
  }

  async updateSite(userId: string, siteId: string, updates: any): Promise<Site> {
    const site = await this.getSiteBySiteId(siteId);
    if (String(site.userId) !== String(userId)) {
      throw new ForbiddenException('Not authorized to update this site');
    }

    // Handle settings update separately to merge properly without spreading Mongoose internals
    if (updates.settings) {
      const existingSettings =
        typeof (site.settings as any)?.toObject === 'function'
          ? (site.settings as any).toObject()
          : site.settings || {};
      site.settings = {
        ...existingSettings,
        ...updates.settings,
      };
      if (typeof (site as any).markModified === 'function') {
        (site as any).markModified('settings');
      }
      delete updates.settings;
    }

    // Apply other updates
    Object.assign(site, updates);
    await site.save();
    return site;
  }

  async deleteSite(userId: string, siteId: string): Promise<void> {
    const site = await this.getSiteBySiteId(siteId);
    if (String(site.userId) !== String(userId)) {
      throw new ForbiddenException('Not authorized to delete this site');
    }

    // Soft delete: mark both isDeleted and isActive=false so deleted sites stay hidden
    // while merely disabled sites remain visible in the dashboard to re-enable.
    site.isDeleted = true;
    site.isActive = false;
    await site.save();

    // Cleanup Qdrant Data
    await this.qdrantService.deletePoints({
      must: [
        {
          key: "siteId",
          match: {
            value: siteId
          }
        }
      ]
    });
  }

  async regenerateApiKey(userId: string, siteId: string): Promise<Site> {
    const site = await this.getSiteBySiteId(siteId);
    if (String(site.userId) !== String(userId)) {
      throw new ForbiddenException('Not authorized to update this site');
    }

    // Generate new API key
    site.apiKey = `sk_${uuidv4().replace(/-/g, '')}`;
    await site.save();
    return site;
  }
}
