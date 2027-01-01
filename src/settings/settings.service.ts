import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { normalizeUserRole } from '../access/access.constants';
import { Setting } from '../entities/setting.entity';
import type { ScoringSettings } from '../scoring';
import {
  DEFAULT_SETTINGS_VALUES,
  SETTINGS_KEYS,
  cloneSettingValue,
  isSettingsKey,
  validateSettingValue,
  type SettingsKey,
  type SettingsValueMap,
} from './settings.schema';

export interface SetSettingOptions {
  updatedBy?: string | null;
  effectiveFrom?: Date;
}

/** Another server may save a setting, and only its own copy is cleared then. */
const CACHE_MS = 5_000;

@Injectable()
export class SettingsService {
  private readonly cache = new Map<
    SettingsKey,
    { value: SettingsValueMap[SettingsKey]; expiresAt: number }
  >();

  constructor(
    @InjectRepository(Setting)
    private readonly settingRepository: Repository<Setting>,
  ) {}

  async get<K extends SettingsKey>(key: K): Promise<SettingsValueMap[K]> {
    if (!isSettingsKey(key)) {
      throw new BadRequestException(`Unknown setting key: ${String(key)}`);
    }

    const cached = this.cache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cloneSettingValue(cached.value as SettingsValueMap[K]);
    }

    const row = await this.settingRepository.findOne({ where: { key } });
    const resolved =
      row && row.value !== undefined && row.value !== null
        ? (row.value as SettingsValueMap[K])
        : DEFAULT_SETTINGS_VALUES[key];

    const stored = cloneSettingValue(resolved);
    this.cache.set(key, { value: stored, expiresAt: Date.now() + CACHE_MS });
    return cloneSettingValue(stored);
  }

  async getAll(): Promise<SettingsValueMap> {
    const rows = await this.settingRepository.find();
    const rowMap = new Map<string, unknown>(rows.map((row) => [row.key, row.value]));

    const result = {} as Record<SettingsKey, unknown>;
    for (const key of SETTINGS_KEYS) {
      const value =
        rowMap.has(key) && rowMap.get(key) !== undefined && rowMap.get(key) !== null
          ? rowMap.get(key)
          : DEFAULT_SETTINGS_VALUES[key];
      const cloned = cloneSettingValue(value);
      this.cache.set(key, {
        value: cloned as SettingsValueMap[SettingsKey],
        expiresAt: Date.now() + CACHE_MS,
      });
      result[key] = cloneSettingValue(cloned);
    }
    return result as SettingsValueMap;
  }

  async getScoringSettings(): Promise<ScoringSettings> {
    const all = await this.getAll();
    return {
      model: all['scoring.model'],
      stepRate: all['scoring.stepRate'],
      start: all['scoring.start'],
      cap: all['scoring.cap'],
      floor: all['scoring.floor'],
      partialStrength: all['scoring.partialStrength'],
      lensPartialStrength: all['scoring.lensPartialStrength'],
      profileSeenMultiplier: all['scoring.profileSeenMultiplier'],
      zeroScoreStrength: all['scoring.zeroScoreStrength'],
      minClearForBand: all['scoring.minClearForBand'],
      clearWindowDays: all['scoring.clearWindowDays'],
      recheckAfterDays: all['scoring.recheckAfterDays'],
      bands: all['scoring.bands'],
      respondentWeight: all['scoring.respondentWeight'],
    };
  }

  /** Under EVIDENCE_STEP only URF_ADMIN sees raw scores; LEGACY_SUM keeps its old behaviour. */
  async hidesRawScoresFrom(role: string | null | undefined): Promise<boolean> {
    return (
      normalizeUserRole(role) !== 'URF_ADMIN' &&
      (await this.get('scoring.model')) === 'EVIDENCE_STEP'
    );
  }

  async set<K extends SettingsKey>(
    key: K,
    value: SettingsValueMap[K],
    options?: SetSettingOptions,
  ): Promise<Setting> {
    const validationError = validateSettingValue(key, value);
    if (validationError) {
      throw new BadRequestException(validationError);
    }

    if (key === 'scoring.start' || key === 'scoring.cap' || key === 'scoring.floor') {
      const next = { ...(await this.getAll()), [key]: value };
      const { 'scoring.floor': floor, 'scoring.start': start, 'scoring.cap': cap } = next;
      if (floor >= cap) {
        throw new BadRequestException(
          `scoring.floor (${floor}) must be less than scoring.cap (${cap})`,
        );
      }
      if (start < floor || start > cap) {
        throw new BadRequestException(
          `scoring.start (${start}) must be between scoring.floor (${floor}) and scoring.cap (${cap})`,
        );
      }
    }

    const effectiveFrom = options?.effectiveFrom ?? new Date();
    if (!(effectiveFrom instanceof Date) || Number.isNaN(effectiveFrom.getTime())) {
      throw new BadRequestException('effectiveFrom must be a valid Date');
    }

    const entity = this.settingRepository.create({
      key,
      value: cloneSettingValue(value),
      updatedBy: options?.updatedBy ?? null,
      effectiveFrom,
    });

    const saved = await this.settingRepository.save(entity);
    this.invalidateCache(key);
    return saved;
  }

  invalidateCache(key?: SettingsKey): void {
    if (key) {
      this.cache.delete(key);
    } else {
      this.cache.clear();
    }
  }

  async seedDefaults(): Promise<void> {
    const values = SETTINGS_KEYS.map((key) => ({
      key,
      value: cloneSettingValue(DEFAULT_SETTINGS_VALUES[key]),
    }));

    await this.settingRepository
      .createQueryBuilder()
      .insert()
      .into(Setting)
      .values(values)
      .orIgnore()
      .execute();

    this.invalidateCache();
  }
}
