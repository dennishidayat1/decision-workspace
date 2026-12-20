import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MarketplaceImportForm } from './marketplace-import';
import { provideHttpClient } from '@angular/common/http';
import { DecisionApi } from '../../services/decision-api';
import { Subject, throwError } from 'rxjs';
import { MarketplaceLinkPreviewResponse } from '../../models/marketplace-link-preview-response';

describe('MarketplaceImport', () => {
  let component: MarketplaceImportForm;
  let fixture: ComponentFixture<MarketplaceImportForm>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MarketplaceImportForm],
      providers: [provideHttpClient(), DecisionApi],
    }).compileComponents();

    fixture = TestBed.createComponent(MarketplaceImportForm);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('cancels a slow import and ignores the old result after reopening', () => {
    const old = new Subject<MarketplaceLinkPreviewResponse>();
    const fresh = new Subject<MarketplaceLinkPreviewResponse>();
    const preview = vi.spyOn(TestBed.inject(DecisionApi), 'previewMarketplaceLink')
      .mockReturnValueOnce(old).mockReturnValueOnce(fresh);
    component.open();
    component.urlControl.setValue('https://tk.tokopedia.com/first');
    component.previewLink();
    component.previewLink();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(component.isLoading()).toBe(true);
    component.close();
    expect(old.observed).toBe(false);
    expect(component.isLoading()).toBe(false);
    component.open();
    component.urlControl.setValue('https://tk.tokopedia.com/second');
    component.previewLink();
    old.next({ sourceUrl: 'old', title: 'Old' });
    expect(component.preview()).toBeNull();
    expect(component.isLoading()).toBe(true);
    fixture.destroy();
    expect(fresh.observed).toBe(false);
  });

  it('releases a stalled request and offers manual entry after two minutes', () => {
    vi.useFakeTimers();
    try {
      const stalled = new Subject<MarketplaceLinkPreviewResponse>();
      vi.spyOn(TestBed.inject(DecisionApi), 'previewMarketplaceLink').mockReturnValue(stalled);
      component.open();
      component.urlControl.setValue('https://tk.tokopedia.com/slow');
      component.previewLink();
      vi.advanceTimersByTime(120_000);
      expect(stalled.observed).toBe(false);
      expect(component.isLoading()).toBe(false);
      expect(component.error()).toContain('enter the details manually');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the option form available when a Shopee link requires manual entry', () => {
    const api = TestBed.inject(DecisionApi);
    vi.spyOn(api, 'previewMarketplaceLink').mockReturnValue(throwError(() => ({
      error: { code: 'manual_entry_required' },
    })));
    component.open();
    component.urlControl.setValue('https://shp.ee/item');
    component.previewLink();
    expect(component.error()).toBe('Enter this Shopee product manually.');
    expect(component.preview()).toBeNull();
    expect(component.isLoading()).toBe(false);
    component.close();
    expect(component.isOpen()).toBe(false);
  });
});
