import {
  Component,
  DestroyRef,
  inject,
  output,
  signal,
} from '@angular/core';
import {
  FormControl,
  ReactiveFormsModule,
} from '@angular/forms';

import {
  IonButton,
  IonIcon,
  IonInput,
  IonModal,
  IonSpinner,
  IonText,
  IonNote,
} from '@ionic/angular';

import {
  closeOutline,
  bagHandleOutline,
  imageOutline,
  openOutline,
} from 'ionicons/icons';

import { addIcons } from 'ionicons';

import { DecisionApi } from '../../services/decision-api';
import { MarketplaceLinkPreviewResponse } from '../../models/marketplace-link-preview-response';
import { finalize, Subject, takeUntil, timeout } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

addIcons({
  closeOutline,
  bagHandleOutline,
  imageOutline,
  openOutline,
});

@Component({
  selector: 'app-marketplace-import-form',
  imports: [
    ReactiveFormsModule,
    IonButton,
    IonIcon,
    IonInput,
    IonModal,
    IonSpinner,
    IonText,
    IonNote,
  ],
  templateUrl: './marketplace-import.html',
  styleUrl: './marketplace-import.scss',
})
export class MarketplaceImportForm {
  protected readonly decisionApi = inject(DecisionApi);
  private readonly destroyRef = inject(DestroyRef);
  private readonly cancel = new Subject<void>();

  readonly productSelected = output<MarketplaceLinkPreviewResponse>();

  readonly isOpen = signal(false);
  readonly isLoading = signal(false);
  readonly error = signal<string | null>(null);
  readonly preview = signal<MarketplaceLinkPreviewResponse | null>(null);

  readonly urlControl = new FormControl('', {nonNullable: true });

  retry(): void {
    this.error.set(null);
    this.preview.set(null);
  }

  open(): void {
    this.cancel.next();
    this.error.set(null);
    this.preview.set(null);
    this.urlControl.setValue('');
    this.isOpen.set(true);
  }

  close(): void {
    this.cancel.next();
    this.isOpen.set(false);
    this.reset();
  }

  previewLink(): void {
    if (!this.isOpen() || this.isLoading()) return;
    const url = this.urlControl.value.trim();

    if (!url) {
      this.error.set(this.decisionApi.marketplaceLinkPrompt);
      return;
    }

    this.isLoading.set(true);
    this.error.set(null);
    this.preview.set(null);

    this.decisionApi
      .previewMarketplaceLink({ url })
      .pipe(
        timeout(120_000),
        takeUntil(this.cancel),
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.isLoading.set(false)),
      )
      .subscribe({
        next: (preview) => {
          this.preview.set(preview);
        },
        error: (error) => {
          if (error.error?.code === 'manual_entry_required') {
            this.error.set('Enter this Shopee product manually.');
            return;
          }
          this.error.set(error.status === 0 || error.status >= 500 || error.name === 'TimeoutError'
            ? 'The marketplace is unavailable. Try again later or enter the details manually.'
            : 'Check the link or enter the product details manually.');
        },
      });
  }

  useProduct(): void {
    const preview = this.preview();

    if (!preview) {
      return;
    }

    this.productSelected.emit(preview);
    this.isOpen.set(false);
    this.reset();
  }

  private reset(): void {
    this.error.set(null);
    this.preview.set(null);
    this.urlControl.setValue('');
  }
}
