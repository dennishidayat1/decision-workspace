import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { environment } from '../../environments/environment';
import { WorkspaceConnection, workspaceConnectionInterceptor } from './workspace-connection';

describe('workspace connection', () => {
  const url = `${environment.apiUrl}/decisions`;
  let client: HttpClient;
  let http: HttpTestingController;
  let connection: WorkspaceConnection;
  let online: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([workspaceConnectionInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    client = TestBed.inject(HttpClient);
    http = TestBed.inject(HttpTestingController);
    connection = TestBed.inject(WorkspaceConnection);
  });

  afterEach(() => {
    online.mockRestore();
    http.verify();
  });

  it('bypasses the HTTP cache and clears a read outage only after a successful response', () => {
    client.get(url).subscribe({ error: () => {} });
    const failed = http.expectOne(url);
    expect(failed.request.cache).toBe('no-store');
    failed.flush(null, { status: 503, statusText: 'Service Unavailable' });
    expect(connection.readUnavailable()).toBe(true);

    window.dispatchEvent(new Event('online'));
    http.expectNone(url);
    expect(connection.readUnavailable()).toBe(true);
    client.get(url).subscribe();
    http.expectOne(url).flush([]);
    expect(connection.readUnavailable()).toBe(false);
  });

  it('rejects offline mutations without sending them or replaying them on reconnect', () => {
    online.mockReturnValue(false);
    const error = vi.fn();
    client.post(url, { title: 'Draft' }).subscribe({ error });
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ status: 0 }));
    expect(connection.writeNotice()).toContain('was not sent');
    expect(connection.pendingWrites()).toBe(0);

    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    http.expectNone(url);
  });

  it('reports uncertain writes and releases the in-flight state after failure', () => {
    const success = vi.fn();
    client.post(url, { title: 'Draft' }).subscribe({ next: success, error: () => {} });
    expect(connection.pendingWrites()).toBe(1);
    http.expectOne(url).error(new ProgressEvent('error'));
    expect(success).not.toHaveBeenCalled();
    expect(connection.writeNotice()).toContain('could not be confirmed');
    expect(connection.pendingWrites()).toBe(0);
  });
});
