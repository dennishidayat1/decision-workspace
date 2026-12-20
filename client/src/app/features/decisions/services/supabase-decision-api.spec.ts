import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from '../../../../environments/environment';
import { AuthService } from '../../../core/auth/auth.service';
import { authInterceptor } from '../../../core/auth/auth.interceptor';
import { WorkspaceConnection, workspaceConnectionInterceptor } from '../../../core/workspace-connection';
import { DecisionApi } from './decision-api';
import { SupabaseDecisionApi } from './supabase-decision-api';
import { DecisionState } from '../state/decision-state';
import { DecisionOption } from '../models/decision-option';
import { OptionImageRecovery } from './option-image-recovery';

describe('Supabase DecisionApi adapter', () => {
  const rest = `${environment.supabaseUrl}/rest/v1`;
  const previousBackend = environment.workspaceBackend;
  const previousApiUrl = environment.apiUrl;
  const version = '2026-12-01T12:00:00.123456+00:00';
  let api: DecisionApi;
  let http: HttpTestingController;
  let token: string;

  beforeEach(() => {
    token = 'account-a';
    environment.workspaceBackend = 'supabase';
    environment.apiUrl = undefined;
    TestBed.configureTestingModule({ providers: [
      provideHttpClient(withInterceptors([authInterceptor, workspaceConnectionInterceptor])),
      provideHttpClientTesting(),
      { provide: DecisionApi, useClass: SupabaseDecisionApi },
      { provide: AuthService, useValue: { get accessToken() { return token; } } },
    ] });
    api = TestBed.inject(DecisionApi);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    environment.workspaceBackend = previousBackend;
    environment.apiUrl = previousApiUrl;
    http.verify();
  });

  it('maps a paginated workspace into the existing flat response with exact timestamp strings', () => {
    const next = vi.fn();
    api.getDecisionWorkspace('d').subscribe(next);
    const request = http.expectOne(req => req.url === `${rest}/Decisions`);
    expect(request.request.params.get('Id')).toBe('eq.d');
    expect(request.request.headers.get('apikey')).toBe(environment.supabaseKey);
    expect(request.request.headers.get('Authorization')).toBe('Bearer account-a');
    expect(request.request.cache).toBe('no-store');
    request.flush([{ Id: 'd', Title: 'Decision' }]);
    http.expectOne(req => req.url === `${rest}/Criteria`).flush([{ Id: 'c', DecisionId: 'd' }],
      { headers: { 'Content-Range': '0-0/1' } });
    http.expectOne(req => req.url === `${rest}/DecisionOptions`).flush([{ Id: 'o', DecisionId: 'd', UpdatedAt: version, ImageUrl: 'image' }],
      { headers: { 'Content-Range': '0-0/1' } });
    http.expectOne(req => req.url === `${rest}/DecisionOptionAttributes` && req.params.get('option.DecisionId') === 'eq.d')
      .flush([{ DecisionOptionId: 'o', Name: 'Color' }], { headers: { 'Content-Range': '0-0/1' } });
    http.expectOne(req => req.url === `${rest}/OptionScores` && req.params.get('option.DecisionId') === 'eq.d')
      .flush([{ DecisionOptionId: 'o', CriterionId: 'c', Score: 5 }], { headers: { 'Content-Range': '0-0/1' } });
    expect(next).toHaveBeenCalledWith({
      decision: { id: 'd', title: 'Decision' },
      criteria: [{ id: 'c', decisionId: 'd' }],
      options: [{ id: 'o', decisionId: 'd', updatedAt: version, imageUrl: 'image' }],
      attributes: [{ decisionOptionId: 'o', name: 'Color' }],
      scores: [{ decisionOptionId: 'o', criterionId: 'c', score: 5 }],
    });
  });

  it('distinguishes an inaccessible parent from an owned parent with no children', () => {
    const error = vi.fn();
    api.getCriteria('foreign').subscribe({ error });
    http.expectOne(req => req.params.get('Id') === 'eq.foreign').flush([]);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));

    const next = vi.fn();
    api.getCriteria('owned').subscribe(next);
    http.expectOne(req => req.params.get('Id') === 'eq.owned').flush([{ Id: 'owned' }]);
    http.expectOne(req => req.params.get('DecisionId') === 'eq.owned').flush([]);
    expect(next).toHaveBeenCalledWith([]);
  });

  it.each([
    [version, 409, 'option_conflict'],
    [undefined, 428, 'option_version_required'],
  ] as const)('sends the version %s and preserves the conflict contract', (expectedUpdatedAt, status, code) => {
    const error = vi.fn();
    api.updateDecisionOption('d', 'o', { title: 'Edited', attributes: [], scores: [], expectedUpdatedAt }).subscribe({ error });
    const request = http.expectOne(`${rest}/rpc/workspace_update_option`);
    expect(request.request.body).toMatchObject({ p_decision_id: 'd', p_option_id: 'o', p_expected_updated_at: expectedUpdatedAt ?? null });
    expect(request.request.body).not.toHaveProperty('p_scores');
    request.flush({ code: `PT${status}`, details: code, message: 'Reload' }, { status, statusText: 'Rejected' });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ status, error: { code, message: 'Reload' } }));
  });

  it('cancels reads and RPC writes on account change and uses the incoming access token', () => {
    const connection = TestBed.inject(WorkspaceConnection);
    const next = vi.fn();
    api.getAllDecisions().subscribe(next);
    api.deleteDecision('old').subscribe(next);
    const read = http.expectOne(req => req.url.endsWith('/Decisions'));
    const write = http.expectOne(`${rest}/rpc/workspace_delete_decision`);
    expect(connection.pendingWrites()).toBe(1);
    connection.resetAccount();
    expect(read.cancelled && write.cancelled).toBe(true);
    expect(connection.pendingWrites()).toBe(0);
    expect(next).not.toHaveBeenCalled();

    token = 'account-b';
    api.getAllDecisions().subscribe(next);
    const incoming = http.expectOne(req => req.url.endsWith('/Decisions'));
    expect(incoming.request.headers.get('Authorization')).toBe('Bearer account-b');
    incoming.flush([{ Id: 'd-b', Title: 'Account B' }], { headers: { 'Content-Range': '0-0/1' } });
    expect(next).toHaveBeenCalledWith([{ id: 'd-b', title: 'Account B' }]);
  });

  it('paginates under a server cap and discards partial results when the account changes', () => {
    const next = vi.fn();
    api.getAllDecisions().subscribe(next);
    http.expectOne(req => req.params.get('offset') === '0')
      .flush([{ Id: 'first' }], { headers: { 'Content-Range': '0-0/3' } });
    const second = http.expectOne(req => req.params.get('offset') === '1');
    expect(next).not.toHaveBeenCalled();
    second.flush([{ Id: 'second' }], { headers: { 'Content-Range': '1-1/3' } });
    const pending = http.expectOne(req => req.params.get('offset') === '2');
    TestBed.inject(WorkspaceConnection).resetAccount();
    expect(pending.cancelled).toBe(true);
    expect(next).not.toHaveBeenCalled();
  });

  it('follows all pages after the server returns fewer rows than requested', () => {
    const next = vi.fn();
    api.getAllDecisions().subscribe(next);
    http.expectOne(req => req.params.get('offset') === '0')
      .flush([{ Id: 'first' }], { headers: { 'Content-Range': '0-0/2' } });
    http.expectOne(req => req.params.get('offset') === '1')
      .flush([{ Id: 'second' }], { headers: { 'Content-Range': '1-1/2' } });
    expect(next).toHaveBeenCalledWith([{ id: 'first' }, { id: 'second' }]);
  });

  it('sends image recovery to the authenticated Supabase function without losing version precision', () => {
    api.refreshOptionImage('d', 'o', version).subscribe();
    const request = http.expectOne(`${environment.supabaseUrl}/functions/v1/workspace-marketplace`);
    expect(request.request.headers.get('apikey')).toBe(environment.supabaseKey);
    expect(request.request.headers.has('x-api-key')).toBe(false);
    expect(request.request.cache).toBe('no-store');
    expect(request.request.body).toEqual({
      action: 'refreshImage', decisionId: 'd', optionId: 'o', expectedUpdatedAt: version, replaceThumbnail: false,
    });
    request.flush({});
  });

  it('routes legacy Tokopedia images through the Supabase image function and preserves signed parameters', () => {
    const source = 'https://images.tokopedia-static.net/photo.png?v=1&sig=a%2Bb';
    const destination = new URL(api.getMarketplaceImageUrl(source)!);
    const project = new URL(environment.supabaseUrl);
    expect(destination.origin).toBe(project.origin);
    expect(destination.pathname).toBe('/functions/v1/marketplace-image');
    expect(destination.searchParams.get('url')).toBe(source);
    api.markImageFailed(destination.href);
    expect(api.getMarketplaceImageUrl(source)).toBeNull();
    api.clearImageFailures(source);
    expect(api.getMarketplaceImageUrl(source)).toBe(destination.href);
    const stored = `${project.origin}/storage/v1/object/public/marketplace-images/imports/new.png`;
    expect(api.getMarketplaceImageUrl(stored)).toBe(stored);
  });

  it('keeps Shopee manual without waking Render or scheduling recovery', () => {
    for (const url of ['https://shp.ee/item', 'https://s.shopee.co.id/item', 'https://shopee.co.id/product/123/456']) {
      expect(api.supportsMarketplaceSource(url)).toBe(false);
      const error = vi.fn();
      api.previewMarketplaceLink({ url }).subscribe({ error });
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ error: { code: 'manual_entry_required' } }));
    }
    expect(api.supportsMarketplaceSource('https://shopee.co.id.evil.test/item')).toBe(false);
    http.expectNone(() => true);
  });

  it('keeps normal reads and saves independent of a slow or failed preview', () => {
    const connection = TestBed.inject(WorkspaceConnection);
    const preview = `${environment.supabaseUrl}/functions/v1/workspace-marketplace`;
    api.previewMarketplaceLink({ url: 'https://tk.tokopedia.com/item' }).subscribe({ error: vi.fn() });
    const pending = http.expectOne(preview);
    expect(pending.request.cache).toBe('no-store');
    expect(pending.request.headers.get('Authorization')).toBe('Bearer account-a');
    expect(connection.pendingWrites()).toBe(0);
    const read = vi.fn();
    api.getAllDecisions().subscribe(read);
    http.expectOne(req => req.url === `${rest}/Decisions`).flush([], { headers: { 'Content-Range': '*/0' } });
    expect(read).toHaveBeenCalledWith([]);
    api.createDecision({ title: 'Independent', question: 'Why?' }).subscribe();
    expect(connection.pendingWrites()).toBe(1);
    http.expectOne(`${rest}/rpc/workspace_create_decision`).flush({ Id: 'new' });
    pending.flush({}, { status: 502, statusText: 'Bad gateway' });
    expect(connection.pendingWrites()).toBe(0);
    expect(connection.readUnavailable()).toBe(false);
    expect(connection.writeNotice()).toBeNull();
    api.previewMarketplaceLink({ url: 'https://vt.tokopedia.com/t/link' }).subscribe();
    const previous = http.expectOne(preview);
    connection.resetAccount();
    expect(previous.cancelled).toBe(true);
  });

  it('limits TikTok recovery to known hosts', () => {
    expect(api.isRecoverableMarketplaceImage('https://p16-oec-sg.ibyteimg.com/image')).toBe(true);
    expect(api.isRecoverableMarketplaceImage('https://other.ibyteimg.com/image')).toBe(false);
  });

  it('automatically recovers a failed TikTok CDN image once and applies only the image fields', () => {
    const state = TestBed.inject(DecisionState);
    const recovery = TestBed.inject(OptionImageRecovery);
    const oldImage = 'https://p16.tiktokcdn.com/old.png';
    const stored = `${environment.supabaseUrl}/storage/v1/object/public/marketplace-images/imports/new.png`;
    const option = {
      decisionId: 'd', id: 'o', title: 'Preserve title', updatedAt: version,
      sourceUrl: 'https://vt.tokopedia.com/t/example', thumbnailUrl: oldImage, imageUrl: oldImage,
    } as DecisionOption;
    state.options.set([option]);
    api.markImageFailed(oldImage);
    recovery.tryAutomatic(option);
    const request = http.expectOne(`${environment.supabaseUrl}/functions/v1/workspace-marketplace`);
    recovery.tryAutomatic(option);
    http.expectNone(`${environment.supabaseUrl}/functions/v1/workspace-marketplace`);
    request.flush({ ...option, title: 'Old server title', imageUrl: stored, thumbnailUrl: stored, updatedAt: 'new' });
    expect(state.options()[0]).toMatchObject({
      title: 'Preserve title', imageUrl: stored, thumbnailUrl: stored, updatedAt: 'new',
    });
  });
});
