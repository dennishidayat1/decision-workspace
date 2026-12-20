import { HttpClient, HttpContext, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { EMPTY, catchError, defer, expand, forkJoin, map, reduce, switchMap, takeUntil, throwError } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { marketplacePreview, WorkspaceConnection } from '../../../core/workspace-connection';
import { CreateCriterionRequest } from '../models/create-criterion-request';
import { CreateDecisionOptionAttributeRequest } from '../models/create-decision-option-attribute-request';
import { CreateDecisionOptionRequest } from '../models/create-decision-option-request';
import { CreateDecisionRequest } from '../models/create-decision-request';
import { CreateDecisionWorkspaceRequest } from '../models/create-decision-workspace-request';
import { CreateOptionScoreRequest } from '../models/create-option-score-request';
import { Criterion } from '../models/criterion';
import { Decision } from '../models/decision';
import { DecisionOption } from '../models/decision-option';
import { DecisionOptionAttribute } from '../models/decision-option-attribute';
import { DecisionWorkspaceResponse } from '../models/decision-workspace-response';
import { OptionScore } from '../models/option-score';
import { PreviewMarketplaceLinkRequest } from '../models/preview-marketplace-link-request';
import { MarketplaceLinkPreviewResponse } from '../models/marketplace-link-preview-response';
import { SaveCriterionRequest } from '../models/save-criterion-request';
import { DecisionApi } from './decision-api';

type Row = Record<string, unknown>;
const tiktokSources = new Set([
  'tiktok.com', 'www.tiktok.com', 'shop.tiktok.com', 'tiktokshop.com', 'www.tiktokshop.com',
  'vt.tiktok.com', 'vm.tiktok.com', 'vt.tokopedia.com', 'shop-id.tokopedia.com',
]);
const tokopediaSources = new Set(['tokopedia.com', 'www.tokopedia.com', 'm.tokopedia.com', 'tk.tokopedia.com']);
const shopeeSources = new Set(['shopee.co.id', 'www.shopee.co.id', 's.shopee.co.id', 'shp.ee']);
const tiktokCdns = ['tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com'];

function httpsHost(value: string | null | undefined) {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url.hostname : '';
  } catch { return ''; }
}

// PostgREST preserves the existing EF column names. Values, especially option
// timestamps used for compare-and-set, pass through without parsing.
function model<T>(row: Row): T {
  return Object.fromEntries(Object.entries(row).map(([name, value]) => [
    name[0].toLowerCase() + name.slice(1), value,
  ])) as T;
}

function decisionParameters(request: CreateDecisionRequest) {
  return {
    p_title: request.title,
    p_question: request.question,
    p_context: request.context,
    p_category: request.category,
  };
}

function optionParameters(request: CreateDecisionOptionRequest) {
  return {
    p_title: request.title,
    p_url: request.url,
    p_thumbnail_url: request.thumbnailUrl,
    p_description: request.description,
    p_price: request.price,
    p_currency: request.currency,
  };
}

@Injectable()
export class SupabaseDecisionApi extends DecisionApi {
  private readonly rest = inject(HttpClient);
  private readonly connection = inject(WorkspaceConnection);
  private readonly restUrl = `${environment.supabaseUrl}/rest/v1`;
  private readonly marketplaceUrl = `${environment.supabaseUrl}/functions/v1/workspace-marketplace`;

  protected override get marketplaceImageProxy() {
    return `${environment.supabaseUrl}/functions/v1/marketplace-image`;
  }

  override get marketplaceLinkPrompt() { return 'Paste a TikTok Shop short link or a Tokopedia link. Enter Shopee products manually.'; }

  override supportsMarketplaceSource(sourceUrl: string | null | undefined) {
    const host = httpsHost(sourceUrl);
    return tiktokSources.has(host) || tokopediaSources.has(host);
  }

  override isRecoverableMarketplaceImage(value: string) {
    const host = httpsHost(value);
    return super.isRecoverableMarketplaceImage(value) ||
      host === 'p16-oec-sg.ibyteimg.com' ||
      tiktokCdns.some(domain => host === domain || host.endsWith(`.${domain}`));
  }

  override previewMarketplaceLink(request: PreviewMarketplaceLinkRequest) {
    if (shopeeSources.has(httpsHost(request.url))) {
      return throwError(() => new HttpErrorResponse({ status: 422, error: { code: 'manual_entry_required' } }));
    }
    return this.rest.post<MarketplaceLinkPreviewResponse>(this.marketplaceUrl, { action: 'preview', url: request.url }, {
      context: new HttpContext().set(marketplacePreview, true),
    });
  }

  override refreshOptionImage(decisionId: string, optionId: string, expectedUpdatedAt: string, replaceThumbnail = false) {
    return this.rest.post<DecisionOption>(this.marketplaceUrl, {
      action: 'refreshImage', decisionId, optionId, expectedUpdatedAt, replaceThumbnail,
    });
  }

  override getAllDecisions() {
    return this.rows<Decision>('Decisions', {}, 'CreatedAt.desc,Id.asc');
  }

  override getDecisionById(id: string) {
    return this.ownedRow('Decisions', '*', { Id: `eq.${id}` }).pipe(map(model<Decision>));
  }

  override getDecisionWorkspace(id: string) {
    return this.getDecisionById(id).pipe(switchMap(decision => forkJoin({
      criteria: this.decisionChildren<Criterion>('Criteria', id),
      options: this.decisionChildren<DecisionOption>('DecisionOptions', id),
      attributes: this.rows<DecisionOptionAttribute>('DecisionOptionAttributes', { 'option.DecisionId': `eq.${id}` },
        'CreatedAt.asc,Id.asc', '*,option:DecisionOptions!inner()'),
      scores: this.rows<OptionScore>('OptionScores', { 'option.DecisionId': `eq.${id}` },
        'DecisionOptionId.asc,CriterionId.asc', '*,option:DecisionOptions!inner()'),
    }).pipe(map((children): DecisionWorkspaceResponse => ({ decision, ...children })))));
  }

  override createDecision(request: CreateDecisionRequest) {
    return this.rpcRow<Decision>('create_decision', decisionParameters(request));
  }

  override createDecisionWorkspace(request: CreateDecisionWorkspaceRequest) {
    return this.rpcRow<Decision>('create_decision', {
      ...decisionParameters(request), p_criteria: request.criteria,
    });
  }

  override updateDecision(id: string, request: CreateDecisionRequest) {
    return this.rpcRow<Decision>('update_decision', { p_decision_id: id, ...decisionParameters(request) });
  }

  override deleteDecision(id: string) {
    return this.rpc<void>('delete_decision', { p_decision_id: id });
  }

  override getDecisionOptions(decisionId: string) {
    return this.ownedRow('Decisions', 'Id', { Id: `eq.${decisionId}` }).pipe(
      switchMap(() => this.decisionChildren<DecisionOption>('DecisionOptions', decisionId)),
    );
  }

  override createDecisionOption(decisionId: string, request: CreateDecisionOptionRequest) {
    return this.rpcRow<DecisionOption>('create_option', {
      p_decision_id: decisionId,
      ...optionParameters(request),
      p_source_url: request.sourceUrl,
      p_source_name: request.sourceName,
      p_image_url: request.imageUrl,
      p_attributes: request.attributes,
      p_scores: request.scores,
    });
  }

  override updateDecisionOption(decisionId: string, optionId: string, request: CreateDecisionOptionRequest) {
    return this.rpcRow<DecisionOption>('update_option', {
      p_decision_id: decisionId, p_option_id: optionId,
      p_expected_updated_at: request.expectedUpdatedAt ?? null,
      ...optionParameters(request),
    });
  }

  override deleteDecisionOption(decisionId: string, optionId: string) {
    return this.rpc<void>('delete_option', { p_decision_id: decisionId, p_option_id: optionId });
  }

  override getDecisionOptionAttributes(decisionId: string, optionId: string) {
    return this.ownedRow('DecisionOptions', 'Id', { DecisionId: `eq.${decisionId}`, Id: `eq.${optionId}` }).pipe(
      switchMap(() => this.rows<DecisionOptionAttribute>('DecisionOptionAttributes', { DecisionOptionId: `eq.${optionId}` })),
    );
  }

  override createDecisionOptionAttribute(decisionId: string, optionId: string, request: CreateDecisionOptionAttributeRequest) {
    return this.rpcRow<DecisionOptionAttribute>('add_option_attribute', {
      p_decision_id: decisionId, p_option_id: optionId, p_name: request.name, p_value: request.value,
    });
  }

  override updateDecisionOptionAttributes(decisionId: string, optionId: string, requests: CreateDecisionOptionAttributeRequest[]) {
    return this.rpc<Row[]>('replace_option_attributes', {
      p_decision_id: decisionId, p_option_id: optionId, p_attributes: requests,
    }).pipe(switchMap(() => this.getDecisionOptionAttributes(decisionId, optionId)));
  }

  override getCriteria(decisionId: string) {
    return this.ownedRow('Decisions', 'Id', { Id: `eq.${decisionId}` }).pipe(
      switchMap(() => this.decisionChildren<Criterion>('Criteria', decisionId)),
    );
  }

  override createCriterion(decisionId: string, request: CreateCriterionRequest) {
    return this.saveCriterion(decisionId, request);
  }

  override updateCriterion(decisionId: string, criterionId: string, request: CreateCriterionRequest) {
    return this.saveCriterion(decisionId, request, criterionId);
  }

  override deleteCriterion(decisionId: string, criterionId: string) {
    return this.rpc<void>('delete_criterion', { p_decision_id: decisionId, p_criterion_id: criterionId });
  }

  override saveCriteria(decisionId: string, requests: SaveCriterionRequest[]) {
    return this.rpc<Row[]>('save_criteria', {
      p_decision_id: decisionId, p_criteria: requests,
    }).pipe(switchMap(() => this.getCriteria(decisionId)));
  }

  override getOptionScores(optionId: string) {
    return this.ownedRow('DecisionOptions', 'Id', { Id: `eq.${optionId}` }).pipe(
      switchMap(() => this.rows<OptionScore>('OptionScores', { DecisionOptionId: `eq.${optionId}` }, 'CriterionId.asc')),
    );
  }

  override createOptionScore(optionId: string, request: CreateOptionScoreRequest) {
    return this.rpcRow<OptionScore>('upsert_score', {
      p_option_id: optionId, p_criterion_id: request.criterionId, p_score: request.score, p_comment: request.comment,
    });
  }

  private saveCriterion(decisionId: string, request: CreateCriterionRequest, criterionId?: string) {
    return this.rpcRow<Criterion>('save_criterion', {
      p_decision_id: decisionId, p_criterion_id: criterionId,
      p_name: request.name, p_importance: request.importance, p_context: request.context,
    });
  }

  private decisionChildren<T>(table: 'Criteria' | 'DecisionOptions', decisionId: string) {
    return this.rows<T>(table, { DecisionId: `eq.${decisionId}` });
  }

  private rows<T>(table: string, filters: Record<string, string>, order = 'CreatedAt.asc,Id.asc', select = '*') {
    const page = (offset: number) => this.rest.get<Row[]>(`${this.restUrl}/${table}`, {
      params: { ...filters, select, order, offset, limit: 500 },
      headers: { Prefer: 'count=exact' },
      observe: 'response',
    }).pipe(
      map(response => {
        const items = response.body ?? [];
        const total = response.headers.get('Content-Range')?.split('/')[1];
        const next = offset + items.length;
        return { items, next: items.length && (total === undefined || total === '*' || next < Number(total)) ? next : null };
      }),
      catchError((error: HttpErrorResponse) => offset > 0 && error.status === 416 && error.error?.code === 'PGRST103'
        ? EMPTY : throwError(() => error)),
    );
    return defer(() => page(0).pipe(
      expand(result => result.next === null ? EMPTY : page(result.next)),
      reduce((all, result) => {
        for (const item of result.items) all.push(model<T>(item));
        return all;
      }, [] as T[]),
      // Cancelling one HTTP page must not complete the accumulator with partial account data.
      takeUntil(this.connection.accountChanges),
    ));
  }

  private ownedRow<T extends Row = Row>(table: string, select: string, filters: Record<string, string>) {
    const url = `${this.restUrl}/${table}`;
    return this.rest.get<T[]>(url, { params: { select, ...filters, limit: 1 } }).pipe(map(rows => {
      if (!rows.length) throw new HttpErrorResponse({ url, status: 404, statusText: 'Not Found' });
      return rows[0];
    }));
  }

  private rpcRow<T>(name: string, body: Row) {
    return this.rpc<Row>(name, body).pipe(map(model<T>));
  }

  private rpc<T>(name: string, body: Row) {
    return this.rest.post<T>(`${this.restUrl}/rpc/workspace_${name}`, body).pipe(
      catchError((error: HttpErrorResponse) => {
        const code = error.error?.details;
        if (code !== 'option_conflict' && code !== 'option_version_required') return throwError(() => error);
        return throwError(() => new HttpErrorResponse({
          status: error.status, statusText: error.statusText, url: error.url ?? undefined,
          headers: error.headers, error: { code, message: error.error.message },
        }));
      }),
    );
  }
}
