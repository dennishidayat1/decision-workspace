import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { createClient } from '@supabase/supabase-js';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { AuthService } from '../../../core/auth/auth.service';
import { authInterceptor } from '../../../core/auth/auth.interceptor';
import { WorkspaceConnection, workspaceConnectionInterceptor } from '../../../core/workspace-connection';
import { DecisionApi } from './decision-api';
import { SupabaseDecisionApi } from './supabase-decision-api';

const local = environment.workspaceBackend === 'supabase' && environment.supabaseUrl === 'http://127.0.0.1:55421';

describe.skipIf(!local)('DecisionApi against local Supabase', () => {
  it('preserves the workspace contract, RPC transactions, optimistic concurrency and account access', async () => {
    const signUp = async (label: string) => {
      const client = createClient(environment.supabaseUrl, environment.supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      const { data, error } = await client.auth.signUp({
        email: `adapter-${label}-${crypto.randomUUID()}@example.test`,
        password: crypto.randomUUID(),
      });
      if (error || !data.session) throw new Error(error?.message ?? 'Local email confirmation must be disabled.');
      return data.session;
    };

    const owner = await signUp('owner');
    const other = await signUp('other');
    let token = owner.access_token;
    TestBed.configureTestingModule({ providers: [
      provideHttpClient(withInterceptors([authInterceptor, workspaceConnectionInterceptor])),
      { provide: DecisionApi, useClass: SupabaseDecisionApi },
      { provide: AuthService, useValue: { get accessToken() { return token; } } },
    ] });
    const api = TestBed.inject(DecisionApi);
    const connection = TestBed.inject(WorkspaceConnection);
    const as = (accessToken: string) => {
      token = accessToken;
      connection.resetAccount();
    };
    const decision = await firstValueFrom(api.createDecisionWorkspace({
      title: 'Adapter fixture', question: 'Which option?', criteria: [{ name: 'Quality', importance: 3 }],
    }));
    const remove: string[] = [decision.id];

    try {
      const standalone = await firstValueFrom(api.createDecision({ title: 'Standalone', question: 'Why?' }));
      remove.push(standalone.id);
      expect((await firstValueFrom(api.getAllDecisions())).map(item => item.id)).toContain(decision.id);
      const changed = await firstValueFrom(api.updateDecision(decision.id, { title: 'Edited', question: 'Which option?' }));
      expect(changed.title).toBe('Edited');
      expect((await firstValueFrom(api.getDecisionById(decision.id))).id).toBe(decision.id);

      const [criterion] = await firstValueFrom(api.getCriteria(decision.id));
      expect(criterion).toMatchObject({ name: 'Quality', importance: 3 });
      const extra = await firstValueFrom(api.createCriterion(decision.id, { name: 'Price', importance: 4 }));
      const updated = await firstValueFrom(api.updateCriterion(decision.id, extra.id, { name: 'Cost', importance: 5 }));
      expect(updated.name).toBe('Cost');
      await firstValueFrom(api.deleteCriterion(decision.id, extra.id));
      const saved = await firstValueFrom(api.saveCriteria(decision.id, [
        { id: criterion.id, name: ' Quality ', importance: 4 }, { name: 'Delivery', importance: 2 },
      ]));
      expect(saved).toHaveLength(2);
      expect(saved.find(item => item.id === criterion.id)).toMatchObject({ name: 'Quality', importance: 4 });

      const option = await firstValueFrom(api.createDecisionOption(decision.id, {
        title: 'First', sourceUrl: 'https://example.test/source', price: 12.5,
        attributes: [{ name: 'Color', value: 'Red' }], scores: [{ criterionId: criterion.id, score: 3 }],
      }));
      const second = await firstValueFrom(api.createDecisionOption(decision.id, {
        title: 'Second', attributes: [], scores: [{ criterionId: criterion.id, score: 4 }],
      }));
      expect((await firstValueFrom(api.getDecisionOptions(decision.id))).map(item => item.id)).toContain(second.id);
      expect(await firstValueFrom(api.getDecisionOptionAttributes(decision.id, option.id))).toMatchObject([{ value: 'Red' }]);
      await firstValueFrom(api.createDecisionOptionAttribute(decision.id, option.id, { name: 'Size', value: 'M' }));
      const replaced = await firstValueFrom(api.updateDecisionOptionAttributes(decision.id, option.id, [
        { name: 'Color', value: 'Blue' }, { name: 'Size', value: 'Small' },
      ]));
      expect(replaced.map(attribute => attribute.value).sort()).toEqual(['Blue', 'Small']);
      await firstValueFrom(api.createOptionScore(option.id, { criterionId: criterion.id, score: 5, comment: 'Changed' }));
      expect(await firstValueFrom(api.getOptionScores(option.id))).toMatchObject([{ score: 5, comment: 'Changed' }]);

      const write = { title: 'First edited', expectedUpdatedAt: option.updatedAt, scores: [], attributes: [] };
      const fresh = await firstValueFrom(api.updateDecisionOption(decision.id, option.id, write));
      expect(fresh.sourceUrl).toBe(option.sourceUrl);
      expect(fresh.updatedAt).not.toBe(option.updatedAt);
      await expect(firstValueFrom(api.updateDecisionOption(decision.id, option.id, write))).rejects.toMatchObject({
        status: 409, error: { code: 'option_conflict' },
      });
      await expect(firstValueFrom(api.updateDecisionOption(decision.id, option.id, { ...write, expectedUpdatedAt: undefined })))
        .rejects.toMatchObject({ status: 428, error: { code: 'option_version_required' } });

      const workspace = await firstValueFrom(api.getDecisionWorkspace(decision.id));
      expect(workspace.options).toHaveLength(2);
      expect(workspace.criteria).toHaveLength(2);
      expect(workspace.attributes).toHaveLength(2);
      expect(workspace.attributes.find(attribute => attribute.value === 'Blue')).toMatchObject({ decisionOptionId: option.id });
      expect(workspace.scores).toHaveLength(2);
      await expect(firstValueFrom(api.createDecisionOption(decision.id, {
        title: 'Rejected option', attributes: [{ name: 'Must roll back', value: 'x' }],
        scores: [{ criterionId: criterion.id, score: 6 }],
      }))).rejects.toMatchObject({ status: 400 });
      expect((await firstValueFrom(api.getDecisionWorkspace(decision.id))).options).toHaveLength(2);

      as(other.access_token);
      expect(await firstValueFrom(api.getAllDecisions())).toEqual([]);
      await expect(firstValueFrom(api.getDecisionWorkspace(decision.id))).rejects.toMatchObject({ status: 404 });
      await expect(firstValueFrom(api.getOptionScores(option.id))).rejects.toMatchObject({ status: 404 });
      await expect(firstValueFrom(api.deleteDecision(decision.id))).rejects.toMatchObject({ status: 404 });
      as(owner.access_token);
      await firstValueFrom(api.deleteDecisionOption(decision.id, option.id));
      const afterDelete = await firstValueFrom(api.getDecisionWorkspace(decision.id));
      expect(afterDelete.options.map(item => item.id)).toEqual([second.id]);
      expect(afterDelete.attributes).toEqual([]);
      expect(afterDelete.scores).toHaveLength(1);
    } finally {
      as(owner.access_token);
      for (const id of remove) await firstValueFrom(api.deleteDecision(id));
    }
    expect(await firstValueFrom(api.getAllDecisions())).toEqual([]);
  }, 25_000);
});
