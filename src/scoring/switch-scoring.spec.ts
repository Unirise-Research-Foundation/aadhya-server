import { ActivitiesService } from '../activities/activities.service';
import { Activity } from '../entities/activity.entity';
import { Assessment } from '../entities/assessment.entity';
import { Intelligence } from '../entities/intelligence.entity';
import { OverrideRequest } from '../entities/override-request.entity';
import { Person } from '../entities/person.entity';
import { Physical } from '../entities/physical.entity';
import { Response } from '../entities/response.entity';
import { Visit } from '../entities/visit.entity';
import { LensService } from '../lens/lens.service';
import { OverridesService } from '../overrides/overrides.service';
import { PlanService } from '../plan/plan.service';
import { ResponsesService } from '../responses/responses.service';
import { DEFAULT_SCORING_SETTINGS } from './constants';
import { ScoringRecomputeService } from './scoring-recompute.service';
import type { ScoringModel } from './types';

const STUDENT = 'student-1';
const ADMIN = { id: 'admin-1', role: 'URF_ADMIN' };

const matches = (row: any, where: Record<string, any> = {}) =>
  Object.entries(where).every(([key, value]) =>
    value?.type === 'isNull' ? (row[key] ?? null) === null : row[key] === value,
  );

/** The real services on one shared store, so that a switch there and back can be followed. */
function createServer() {
  const tables = new Map<unknown, any[]>();
  const rows = (entity: unknown) => {
    if (!tables.has(entity)) tables.set(entity, []);
    return tables.get(entity)!;
  };
  let clock = Date.parse('2026-12-01T08:00:00Z');
  const tick = () => new Date((clock += 60_000));

  const load = (entity: unknown, row: any) => {
    if (!row) return null;
    const copy = structuredClone(row);
    if (entity === Response) {
      copy.activity = rows(Activity).find((a) => a.id === row.activityId) ?? null;
      copy.visit = rows(Visit).find((v) => v.id === row.visitId) ?? null;
    }
    return copy;
  };
  const repository = (entity: unknown) => ({
    create: (values: any) => ({ ...values }),
    find: async ({ where }: any = {}) =>
      rows(entity)
        .filter((row) => matches(row, where))
        .map((row) => load(entity, row)),
    findOne: async ({ where }: any) =>
      load(
        entity,
        rows(entity).find((row) => matches(row, where)),
      ),
    save: async (row: any) => {
      row.id ??= `row-${rows(entity).length + 1}`;
      row.createdAt ??= tick();
      const index = rows(entity).findIndex((other) => other.id === row.id);
      const stored = structuredClone(row);
      if (index < 0) rows(entity).push(stored);
      else rows(entity)[index] = stored;
      return row;
    },
  });
  const createQueryBuilder = (from?: unknown) => {
    let entity = from;
    let filter: any = {};
    let inserted: any;
    const builder: any = {
      setLock: () => builder,
      where: (_sql: string, params: any) => {
        filter = params;
        return builder;
      },
      getOne: async () => repository(entity).findOne({ where: filter }),
      insert: () => builder,
      into: (target: unknown) => {
        entity = target;
        return builder;
      },
      values: (values: any) => {
        inserted = values;
        return builder;
      },
      orIgnore: () => builder,
      execute: async () => repository(entity).save({ ...inserted }),
    };
    return builder;
  };
  const manager = { getRepository: repository, createQueryBuilder };
  const dataSource: any = {
    getRepository: repository,
    transaction: (work: (m: typeof manager) => Promise<unknown>) => work(manager),
  };

  let model: ScoringModel = 'LEGACY_SUM';
  const settings: any = {
    get: async (key: string) =>
      ({ 'scoring.model': model, 'lens.viewDifferenceLimit': 30 })[key as 'scoring.model'],
    getScoringSettings: async () => ({ ...DEFAULT_SCORING_SETTINGS, model }),
  };

  const repo = (entity: unknown) => repository(entity) as any;
  const recompute = new ScoringRecomputeService(dataSource, settings);
  const lens = new LensService(
    repo(Assessment),
    repo(Activity),
    repo(Response),
    repo(Intelligence),
    settings,
    repo(Physical),
  );
  const responses = new ResponsesService(repo(Response), repo(Activity), settings, dataSource, {
    checkAndGuard: async () => ({ idStub: false, consentStub: false }),
  } as any);

  rows(Person).push({ id: STUDENT, name: 'Made-up Student', deletedAt: null });
  rows(Assessment).push({ id: 'assessment-1', activeVersion: 1 });
  const question = (domain: string, attribute: string, number: number) => {
    const id = `${attribute}-${number}`;
    if (!rows(Activity).some((a) => a.id === id)) {
      rows(Activity).push({
        id,
        assessmentId: 'assessment-1',
        domain,
        attribute,
        assessmentKind: domain === 'physical' ? 'PHYSICAL' : 'INTELLIGENCE',
        version: 1,
        isActive: true,
        metadata: {
          options: [
            { value: 1, label: 'Completely agree', scoreAdjustment: 5 },
            { value: 5, label: 'Completely disagree', scoreAdjustment: -5 },
          ],
        },
      });
    }
    return id;
  };

  return {
    rows,
    lens,
    plan: new PlanService(repo(Person), repo(Physical), lens),
    activities: new (ActivitiesService as any)(
      repo(Intelligence),
      repo(Physical),
      repo(Activity),
      repo(Assessment),
      settings,
    ) as ActivitiesService,
    overrides: new OverridesService(dataSource, settings, recompute, {
      checkAccess: async () => ({ allowed: true }),
    } as any),
    now: tick,
    switchTo: (next: ScoringModel) => {
      model = next;
    },
    recalculate: () => recompute.recomputePerson(STUDENT, tick()),
    answer: (domain: string, attribute: string, number: number, option: number) =>
      responses.submitAnswer(question(domain, attribute, number), option, STUDENT, 3, {
        respondentRole: 'TEACHER',
        observerId: 'teacher-1',
        now: tick(),
      }),
  };
}

type Server = ReturnType<typeof createServer>;

const visionEverywhere = async (server: Server) => {
  const admin = { viewerRole: 'URF_ADMIN', now: server.now() };
  const { results } = await server.lens.getPhysicalResults(STUDENT, admin);
  const plan = await server.plan.getLivingPlan(STUDENT, admin);
  return {
    results: results.find((r) => r.attribute === 'vision')?.score,
    plan: plan.physical.find((p) => p.attribute === 'vision')?.value,
    activities: (await server.activities.getPhysical(STUDENT)).physical.vision,
  };
};
const everywhere = (score: number) => ({ results: score, plan: score, activities: score });

const musicalResult = async (server: Server) =>
  (
    await server.lens.getResults(STUDENT, { viewerRole: 'TEACHER', now: server.now() })
  ).results.find((r) => r.key === 'mus')?.score;

describe('switching from the old scoring to the new one and back', () => {
  describe('physical scores', () => {
    const answerOldVisionTo85 = async (server: Server) => {
      for (let i = 1; i <= 7; i += 1) await server.answer('physical', 'vision', i, 1);
    };

    it('keeps the old score and the new score apart on every page', async () => {
      const server = createServer();
      await answerOldVisionTo85(server);
      await expect(visionEverywhere(server)).resolves.toEqual(everywhere(85));

      server.switchTo('EVIDENCE_STEP');
      await server.recalculate();
      await expect(visionEverywhere(server)).resolves.toEqual(everywhere(50));
      for (let i = 1; i <= 5; i += 1) await server.answer('physical', 'vision', i, 5);
      const { physical } = await server.recalculate();
      const newScore = physical!.data.vision;
      expect(newScore).toBeLessThan(50);
      await expect(visionEverywhere(server)).resolves.toEqual(everywhere(newScore));

      server.switchTo('LEGACY_SUM');
      await expect(visionEverywhere(server)).resolves.toEqual(everywhere(85));
      // The next old answer goes on from the old score
      const reply = await server.answer('physical', 'vision', 8, 5);
      expect(reply.scores.vision).toBe(80);

      server.switchTo('EVIDENCE_STEP');
      await expect(visionEverywhere(server)).resolves.toEqual(everywhere(newScore));
    });

    it('keeps an old score that no saved answer explains, such as one changed by hand', async () => {
      const server = createServer();
      server.rows(Physical).push({ id: 'p', personId: STUDENT, data: { vision: 72 }, meta: null });
      server.switchTo('EVIDENCE_STEP');
      await server.answer('physical', 'vision', 1, 1);
      await server.recalculate();
      server.switchTo('LEGACY_SUM');
      await expect(visionEverywhere(server)).resolves.toEqual(everywhere(72));
    });

    it('does not make up old scores for a student who only answered under the new scoring', async () => {
      const server = createServer();
      server.switchTo('EVIDENCE_STEP');
      await server.answer('physical', 'vision', 1, 1);
      await server.recalculate();
      server.switchTo('LEGACY_SUM');
      const plan = await server.plan.getLivingPlan(STUDENT, { viewerRole: 'URF_ADMIN' });
      expect(plan.physical.map((p) => p.status)).not.toContain('AVAILABLE');
    });

    it.each(['a recalculation', 'a new answer', 'an old answer'])(
      'brings back an old score that an earlier version overwrote, at %s',
      async (trigger) => {
        const server = createServer();
        await answerOldVisionTo85(server);
        // What the earlier version left behind: the new number in place of the old one
        const overwritten = server.rows(Physical)[0];
        overwritten.data.vision = 50;
        overwritten.meta = {
          vision: { clearCount12m: 0, lastEvidenceAt: null, band: 'UNDER_RESEARCH' },
        };

        if (trigger === 'an old answer') {
          const reply = await server.answer('physical', 'vision', 8, 1);
          expect(reply.scores.vision).toBe(90);
          return;
        }
        server.switchTo('EVIDENCE_STEP');
        await (trigger === 'a recalculation'
          ? server.recalculate()
          : server.answer('physical', 'hearing', 1, 1));
        server.switchTo('LEGACY_SUM');
        await expect(visionEverywhere(server)).resolves.toEqual(everywhere(85));
      },
    );
  });

  describe('intelligence scores', () => {
    const NEW_NAMES = /^[A-Z_]+$/;

    it('gives the student and the teacher the same score, from the scoring that is on', async () => {
      const server = createServer();
      await server.answer('intelligence', 'musical', 1, 1);
      await server.answer('intelligence', 'musical', 2, 5);

      server.switchTo('EVIDENCE_STEP');
      let reply;
      for (let i = 1; i <= 8; i += 1) reply = await server.answer('intelligence', 'musical', i, 1);
      const recalculated = (await server.recalculate()).intelligence.data;
      const shownNew = (await server.activities.getIntelligences(STUDENT)).intelligences;
      for (const scores of [reply!.scores, reply!.intelligences!, recalculated, shownNew]) {
        expect(Object.keys(scores)).toHaveLength(8);
        expect(Object.keys(scores).every((name) => NEW_NAMES.test(name))).toBe(true);
        expect(scores.MUSICAL).toBeCloseTo(78.5, 1);
      }

      server.switchTo('LEGACY_SUM');
      const shownOld = (await server.activities.getIntelligences(STUDENT)).intelligences;
      expect(Object.keys(shownOld)).toHaveLength(8);
      expect(Object.keys(shownOld).some((name) => NEW_NAMES.test(name))).toBe(false);
      expect(shownOld.musical).toBe(50);
      await expect(musicalResult(server)).resolves.toBe(50);

      const oldReply = await server.answer('intelligence', 'musical', 3, 1);
      for (const scores of [oldReply.scores, oldReply.intelligences!]) {
        expect(Object.keys(scores).some((name) => NEW_NAMES.test(name))).toBe(false);
        expect(scores.musical).toBe(55);
      }
    });

    it('keeps a change by hand made under the old scoring', async () => {
      const server = createServer();
      await server.answer('intelligence', 'musical', 1, 1);
      const request = await server.overrides.createRequest(
        { personId: STUDENT, intelligence: 'mus', requestedValue: 72, reason: 'Seen in class' },
        'teacher-1',
        server.now(),
      );
      await server.overrides.apply(request.id, ADMIN, server.now());
      expect(server.rows(OverrideRequest)[0].status).toBe('APPLIED');

      server.switchTo('EVIDENCE_STEP');
      await server.recalculate();
      server.switchTo('LEGACY_SUM');
      await expect(musicalResult(server)).resolves.toBe(72);
      const { intelligences } = await server.activities.getIntelligences(STUDENT);
      expect(intelligences.musical).toBe(72);
    });
  });
});
