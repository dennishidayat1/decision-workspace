import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MarketplaceImportForm } from './marketplace-import';
import { provideHttpClient } from '@angular/common/http';
import { DecisionApi } from '../../services/decision-api';
import { throwError } from 'rxjs';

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
