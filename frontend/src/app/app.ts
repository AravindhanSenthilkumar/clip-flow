import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { ChangeDetectorRef, Component, ElementRef, HostListener, OnInit, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom, Observable, Subscription } from 'rxjs';

interface Source {
  id: string;
  name: string;
  duration: number;
  width: number;
  height: number;
  previewUrl: string;
}

interface AiMetadataResponse {
  title: string;
  description: string;
  tags: string;
  caption: string;
}

interface NextSlotItem {
  localInput: string;
  formatted: string;
  iso: string;
  utcIso: string;
}

interface NextSlotsResponse {
  timezone: string;
  youtubeConnected: boolean;
  liveSynced?: boolean;
  needsReauth?: boolean;
  warning?: string;
  occupied?: string[];
  slots: NextSlotItem[];
}

interface Clip {
  id: number;
  start: number;
  end: number;
  previewTime: number;
  title: string;
  description: string;
  tags: string;
  publishAt: string;
  customPublishAt?: boolean;
  generated: boolean;
  aiLoading: boolean;
  state: 'ready' | 'rendering';
  youtubeState: 'ready' | 'uploading' | 'uploaded' | 'failed';
  progressId: string;
  progressPercent: number;
  progressStage: string;
  renderedId?: string;
  youtubeUrl?: string;
  youtubeError?: string;
}

interface InstagramReel {
  id: number;
  start: number;
  end: number;
  previewTime: number;
  caption: string;
  shareToFeed: boolean;
  generated: boolean;
  aiLoading: boolean;
  state: 'waiting' | 'rendering' | 'uploading' | 'uploaded' | 'failed' | 'canceled';
  progressId: string;
  progressPercent: number;
  progressStage: string;
  error?: string;
  mediaId?: string;
  permalink?: string;
  permalinkWarning?: boolean;
  cleanupWarning?: boolean;
  renderedId?: string;
  fileName?: string;
  folder?: string;
  downloadUrl?: string;
}

interface RenderedClip {
  id: string;
  fileName?: string;
  folder?: string;
  downloadUrl?: string;
}

interface UploadResult {
  videoId: string;
  url: string;
}

interface InstagramUploadResult {
  mediaId: string;
  cleanupWarning: boolean;
  permalink?: string | null;
  permalinkWarning?: boolean;
}

interface InstagramStatus {
  configured: boolean;
  accountConnected: boolean;
  connected: boolean;
  hostingConfigured: boolean;
  username?: string;
  error?: string;
}

interface ApiValidationIssue {
  field: string;
  message: string;
}

interface TaskProgress {
  percent: number;
  stage: string;
  status: 'running' | 'completed' | 'failed' | 'canceled';
}

interface PublishRecoverySnapshot {
  source: Source;
  clips: Clip[];
  reels: InstagramReel[];
  clipCount: number;
  resizeMode: 'crop' | 'fit';
  progressIds: string[];
  savedAt: number;
}

@Component({
  selector: 'app-root',
  imports: [FormsModule],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App implements OnInit {
  @ViewChild('contentWrap') private contentWrap?: ElementRef<HTMLElement>;

  source: Source | null = null;
  sourceMode: 'youtube' | 'local' = 'youtube';
  youtubeUrl = '';
  rightsConfirmed = false;
  selectedFile: File | null = null;
  clips: Clip[] = [];
  clipCount = 3;
  resizeMode: 'crop' | 'fit' = 'crop';
  currentTime = 0;
  step: 1 | 2 | 3 = 1;
  busy = false;
  connectingYoutube = false;
  youtubeConnected = false;
  youtubeConfigured = false;
  youtubeHasReadScope = false;
  channelOccupiedSlots: string[] = [];
  instagramConnected = false;
  instagramAccountConnected = false;
  instagramConfigured = false;
  instagramHostingConfigured = false;
  instagramUsername = '';
  instagramError = '';
  reels: InstagramReel[] = [];
  message = '';
  messageType: 'error' | 'success' | 'info' = 'info';
  completedCount = 0;
  cancelDialogOpen = false;
  cancelRequestInProgress = false;
  cancelDialogError = '';
  publishCancelled = false;
  private publishNavigationGuard = false;
  publishDiscarded = false;
  isGeneratingAll = false;
  generatingAllProgress = 0;
  generatingAllTotal = 0;
  isAutoScheduling = false;

  constructor(
    private readonly http: HttpClient,
    private readonly changeDetector: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    this.restoreInterruptedPublish();
    const youtubeResult = new URLSearchParams(window.location.search).get('youtube');
    if (youtubeResult === 'connected') {
      this.showMessage('YouTube is connected and ready to publish.', 'success');
    } else if (youtubeResult === 'cancelled') {
      this.showMessage('YouTube connection was cancelled or expired. You can try again.', 'info');
    } else if (youtubeResult === 'error') {
      this.showMessage('YouTube connection could not be completed. Check OAuth settings and try again.', 'error');
    }
    if (youtubeResult) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    this.refreshYoutubeStatus();
    this.refreshInstagramStatus();
    this.loadOccupiedSlots();
  }

  @HostListener('window:focus')
  onWindowFocus(): void {
    this.refreshYoutubeStatus();
    this.refreshInstagramStatus();
    this.loadOccupiedSlots();
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.publishNavigationGuard && this.busy) {
      this.savePublishRecoverySnapshot();
      event.preventDefault();
      event.returnValue = '';
    }
  }

  @HostListener('window:pagehide')
  onPageHide(): void {
    if (!this.publishNavigationGuard || !this.busy) {
      return;
    }
    const snapshot = this.savePublishRecoverySnapshot();
    if (!snapshot) {
      return;
    }
    sessionStorage.setItem('clipflow-publish-recovery-confirmed', 'true');
    if (snapshot.progressIds.length) {
      const body = new Blob(
        [JSON.stringify({ progressIds: snapshot.progressIds })],
        { type: 'application/json' },
      );
      if (!navigator.sendBeacon('/api/tasks/cancel', body)) {
        void fetch('/api/tasks/cancel', {
          method: 'POST',
          body: JSON.stringify({ progressIds: snapshot.progressIds }),
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
        });
      }
    }
  }

  @HostListener('window:popstate')
  onBrowserBack(): void {
    if (this.step !== 3 || this.cancelDialogOpen) {
      return;
    }
    if (this.allUploadsComplete) {
      this.goToStep(1);
      return;
    }
    window.history.pushState({ clipflowPublish: true }, '', window.location.href);
    this.cancelPublishView();
  }

  cancelPublishView(): void {
    this.cancelDialogError = '';
    this.cancelDialogOpen = true;
  }

  async confirmCancelPublish(): Promise<void> {
    if (this.cancelRequestInProgress) {
      return;
    }
    this.cancelDialogError = '';
    this.cancelRequestInProgress = true;
    try {
      const operationInProgress = this.busy;
      const progressIds = this.busy
        ? [
            ...this.clips.filter((clip) => clip.youtubeState !== 'uploaded').map((clip) => clip.progressId),
            ...this.reels.filter((reel) => reel.state !== 'uploaded').map((reel) => reel.progressId),
          ]
        : [];
      this.publishCancelled = operationInProgress;
      if (progressIds.length) {
        await firstValueFrom(this.http.post<{ cancelled: number }>('/api/tasks/cancel', { progressIds }));
      }
      this.publishNavigationGuard = false;
      this.publishDiscarded = operationInProgress;
      this.setStep(2);
      this.cancelDialogOpen = false;
      this.showMessage(
        operationInProgress
          ? 'Publishing canceled. An upload chunk already in progress may finish, but no further items will start.'
          : 'Returned to Set your clips.',
        'info',
      );
    } catch (error) {
      this.publishCancelled = false;
      this.cancelDialogError = this.errorText(error, 'Could not cancel publishing. Please try again.');
    } finally {
      this.cancelRequestInProgress = false;
      this.changeDetector.markForCheck();
    }
  }

  closeCancelDialog(): void {
    if (this.cancelRequestInProgress) {
      return;
    }
    this.cancelDialogOpen = false;
    this.cancelDialogError = '';
  }

  private savePublishRecoverySnapshot(): PublishRecoverySnapshot | null {
    if (!this.source) {
      return null;
    }
    const snapshot: PublishRecoverySnapshot = {
      source: this.source,
      clips: this.clips,
      reels: this.reels,
      clipCount: this.clipCount,
      resizeMode: this.resizeMode,
      progressIds: [
        ...this.clips.filter((clip) => clip.youtubeState !== 'uploaded').map((clip) => clip.progressId),
        ...this.reels.filter((reel) => reel.state !== 'uploaded').map((reel) => reel.progressId),
      ],
      savedAt: Date.now(),
    };
    sessionStorage.setItem('clipflow-publish-recovery', JSON.stringify(snapshot));
    return snapshot;
  }

  private restoreInterruptedPublish(): void {
    const confirmed = sessionStorage.getItem('clipflow-publish-recovery-confirmed') === 'true';
    const serialized = sessionStorage.getItem('clipflow-publish-recovery');
    sessionStorage.removeItem('clipflow-publish-recovery-confirmed');
    sessionStorage.removeItem('clipflow-publish-recovery');
    if (!confirmed || !serialized) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(serialized);
    } catch (error) {
      this.showMessage('Could not restore the interrupted publishing details. Please select your video again.', 'error');
      return;
    }
    if (!this.isPublishRecoverySnapshot(parsed)) {
      this.showMessage('The interrupted publishing details were invalid. Please select your video again.', 'error');
      return;
    }

    this.source = parsed.source;
    this.clips = parsed.clips.map((clip) => ({
      ...clip,
      previewTime: clip.start,
      generated: true,
      state: 'ready',
      youtubeState: clip.youtubeState === 'uploaded' ? 'uploaded' : 'ready',
      progressStage: clip.youtubeState === 'uploaded' ? 'Uploaded' : 'Canceled',
    }));
    this.reels = parsed.reels.map((reel) => ({
      ...reel,
      caption: typeof reel.caption === 'string' ? reel.caption : '',
      shareToFeed: typeof reel.shareToFeed === 'boolean' ? reel.shareToFeed : true,
      previewTime: reel.start,
      generated: true,
      state: reel.state === 'uploaded' ? 'uploaded' : reel.renderedId ? 'waiting' : 'waiting',
      progressStage: reel.state === 'uploaded' ? 'Published to Instagram' : reel.renderedId ? 'Ready to retry' : 'Canceled',
    }));
    this.clipCount = parsed.clipCount;
    this.resizeMode = 'crop';
    this.completedCount = this.clips.filter((clip) => clip.youtubeState === 'uploaded').length +
      this.reels.filter((reel) => reel.state === 'uploaded').length;
    this.setStep(2);
    this.busy = false;
    this.publishNavigationGuard = false;
    this.publishDiscarded = false;
    this.publishCancelled = false;
    if (parsed.progressIds.length) {
      this.http.post<{ cancelled: number }>('/api/tasks/cancel', { progressIds: parsed.progressIds }).subscribe({
        next: () => this.showMessage(
          'Publishing was stopped and your details were restored. Check YouTube and Instagram before retrying an upload that was in progress.',
          'info',
        ),
        error: () => this.showMessage(
          'Your details were restored, but the backend could not confirm cancellation. Check YouTube, Instagram, and backend status before retrying.',
          'error',
        ),
      });
    } else {
      this.showMessage('Your details were restored. Publishing had already finished.', 'info');
    }
  }

  private isPublishRecoverySnapshot(value: unknown): value is PublishRecoverySnapshot {
    if (!value || typeof value !== 'object') {
      return false;
    }
    const snapshot = value as Partial<PublishRecoverySnapshot>;
    return !!snapshot.source &&
      this.isSource(snapshot.source) &&
      Array.isArray(snapshot.clips) &&
      snapshot.clips.every((clip) =>
        !!clip &&
        Number.isInteger(clip.id) &&
        Number.isFinite(clip.start) &&
        Number.isFinite(clip.end) &&
        typeof clip.title === 'string' &&
        typeof clip.description === 'string' &&
        typeof clip.tags === 'string' &&
        typeof clip.publishAt === 'string' &&
        /^[a-f0-9]{32}$/.test(clip.progressId)) &&
      Array.isArray(snapshot.reels) &&
      snapshot.reels.every((reel) =>
        !!reel &&
        Number.isInteger(reel.id) &&
        Number.isFinite(reel.start) &&
        Number.isFinite(reel.end) &&
        (reel.caption === undefined || typeof reel.caption === 'string') &&
        (reel.shareToFeed === undefined || typeof reel.shareToFeed === 'boolean') &&
        /^[a-f0-9]{32}$/.test(reel.progressId)) &&
      Number.isInteger(snapshot.clipCount) &&
      (snapshot.resizeMode === 'crop' || snapshot.resizeMode === 'fit') &&
      Array.isArray(snapshot.progressIds) &&
      snapshot.progressIds.every((id) => /^[a-f0-9]{32}$/.test(id)) &&
      typeof snapshot.savedAt === 'number' &&
      Number.isFinite(snapshot.savedAt) &&
      snapshot.savedAt <= Date.now() &&
      Date.now() - snapshot.savedAt < 15 * 60 * 1000;
  }

  get durationLabel(): string {
    return this.formatTime(this.source?.duration ?? 0);
  }

  get validTimings(): boolean {
    if (!this.source) {
      return false;
    }
    const duration = this.source.duration;
    return this.clips.every((clip) =>
      !this.timingError(clip, duration) &&
      clip.title.trim().length > 0 &&
      clip.title.trim().length <= 100 &&
      !this.publishTimeError(clip)
    );
  }

  get validClips(): boolean {
    return this.canPublish;
  }

  get allGenerated(): boolean {
    if (this.clips.length === 0 && this.reels.length === 0) {
      return false;
    }
    const clipsGenerated = this.clips.every((clip) => clip.generated);
    const reelsGenerated = this.reels.every((reel) => reel.generated);
    return clipsGenerated && reelsGenerated;
  }

  get anyAiLoading(): boolean {
    return this.isGeneratingAll || this.clips.some((c) => c.aiLoading) || this.reels.some((r) => r.aiLoading);
  }

  get canPublish(): boolean {
    if (this.busy || !this.source || this.anyAiLoading) {
      return false;
    }
    if (this.clips.length === 0 && this.reels.length === 0) {
      return false;
    }
    if (!this.allGenerated) {
      return false;
    }
    if (!this.validTimings || !this.validInstagramRanges) {
      return false;
    }
    if (this.clips.length > 0 && !this.youtubeConnected) {
      return false;
    }
    if (this.reels.length > 0 && (!this.instagramAccountConnected || !this.instagramHostingConfigured)) {
      return false;
    }
    return true;
  }

  get publishDisabledReason(): string {
    if (!this.source) {
      return 'Choose a source video first.';
    }
    if (this.anyAiLoading) {
      return 'AI metadata generation is in progress. Please wait…';
    }
    if (this.clips.length === 0 && this.reels.length === 0) {
      return 'Add at least one YouTube Short or Instagram Reel.';
    }
    const ungeneratedShorts = this.clips.filter((c) => !c.generated).length;
    const ungeneratedReels = this.reels.filter((r) => !r.generated).length;
    if (ungeneratedShorts > 0 || ungeneratedReels > 0) {
      const parts: string[] = [];
      if (ungeneratedShorts > 0) {
        parts.push(`${ungeneratedShorts} Short${ungeneratedShorts > 1 ? 's' : ''}`);
      }
      if (ungeneratedReels > 0) {
        parts.push(`${ungeneratedReels} Reel${ungeneratedReels > 1 ? 's' : ''}`);
      }
      return `Click "Generate" on ${parts.join(' and ')} to finalize timing.`;
    }
    const untitledShorts = this.clips.filter((c) => !c.title.trim()).length;
    if (untitledShorts > 0) {
      return 'Enter a title for each YouTube Short.';
    }
    if (!this.validTimings) {
      return 'Check each Short for timing or scheduling errors.';
    }
    if (!this.validInstagramRanges) {
      return 'Check each Instagram Reel range (must be 3s to 15min).';
    }
    if (this.clips.length > 0 && !this.youtubeConnected) {
      return 'Connect your YouTube account before uploading.';
    }
    if (this.reels.length > 0 && !this.instagramAccountConnected) {
      return 'Connect your Instagram account before publishing.';
    }
    if (this.reels.length > 0 && !this.instagramHostingConfigured) {
      return 'Configure Cloudinary temporary hosting for Instagram Reels.';
    }
    return '';
  }

  async generateClip(clip: Clip): Promise<void> {
    if (!this.source) {
      return;
    }
    const err = this.timingError(clip, this.source.duration);
    if (err) {
      this.showMessage(err, 'error');
      this.changeDetector.markForCheck();
      return;
    }

    clip.aiLoading = true;
    this.showMessage(`Analyzing Short ${clip.id} video with AI…`, 'info');
    this.changeDetector.markForCheck();
    try {
      const metadata = await firstValueFrom(
        this.http.post<AiMetadataResponse>('/api/ai/metadata', {
          sourceId: this.source.id,
          start: clip.start,
          end: clip.end,
          clipType: 'short',
        }),
      );
      if (metadata.title) {
        clip.title = metadata.title;
      }
      if (metadata.description) {
        clip.description = metadata.description;
      }
      if (metadata.tags) {
        clip.tags = metadata.tags;
      }
      clip.generated = true;
      this.showMessage(`AI generated title, description, and tags for Short ${clip.id}.`, 'success');
    } catch (error) {
      const message = this.errorText(error as HttpErrorResponse);
      this.showMessage(`AI generation for Short ${clip.id} failed (${message}). You can edit details manually.`, 'error');
      if (!clip.title.trim()) {
        clip.title = `Short ${clip.id}`;
      }
      clip.generated = true;
    } finally {
      clip.aiLoading = false;
      this.changeDetector.markForCheck();
    }
  }

  editClipTiming(clip: Clip): void {
    clip.generated = false;
    this.changeDetector.markForCheck();
  }

  async regenerateClipWithAi(clip: Clip): Promise<void> {
    clip.generated = false;
    await this.generateClip(clip);
  }

  async generateReel(reel: InstagramReel): Promise<void> {
    if (!this.source) {
      return;
    }
    const err = this.instagramRangeError(reel);
    if (err) {
      this.showMessage(err, 'error');
      this.changeDetector.markForCheck();
      return;
    }

    reel.aiLoading = true;
    this.showMessage(`Analyzing Reel ${reel.id} video with AI…`, 'info');
    this.changeDetector.markForCheck();
    try {
      const metadata = await firstValueFrom(
        this.http.post<AiMetadataResponse>('/api/ai/metadata', {
          sourceId: this.source.id,
          start: reel.start,
          end: reel.end,
          clipType: 'reel',
        }),
      );
      if (metadata.caption) {
        reel.caption = metadata.caption;
      }
      reel.generated = true;
      this.showMessage(`AI generated caption for Reel ${reel.id}.`, 'success');
    } catch (error) {
      const message = this.errorText(error as HttpErrorResponse);
      this.showMessage(`AI generation for Reel ${reel.id} failed (${message}). You can enter caption manually.`, 'error');
      reel.generated = true;
    } finally {
      reel.aiLoading = false;
      this.changeDetector.markForCheck();
    }
  }

  editReelTiming(reel: InstagramReel): void {
    reel.generated = false;
    this.changeDetector.markForCheck();
  }

  async regenerateReelWithAi(reel: InstagramReel): Promise<void> {
    reel.generated = false;
    await this.generateReel(reel);
  }

  get ungeneratedClips(): Clip[] {
    return this.clips.filter((clip) => !clip.generated);
  }

  get ungeneratedReels(): InstagramReel[] {
    return this.reels.filter((reel) => !reel.generated);
  }

  get ungeneratedCount(): number {
    return this.ungeneratedClips.length + this.ungeneratedReels.length;
  }

  get hasUngeneratedCards(): boolean {
    return this.ungeneratedCount > 0;
  }

  async generateAll(target: 'all' | 'shorts' | 'reels' = 'all'): Promise<void> {
    if (!this.source || this.isGeneratingAll || this.busy) {
      return;
    }

    const clipsToGenerate = target === 'reels' ? [] : this.ungeneratedClips;
    const reelsToGenerate = target === 'shorts' ? [] : this.ungeneratedReels;
    const totalCount = clipsToGenerate.length + reelsToGenerate.length;

    if (totalCount === 0) {
      this.showMessage('All selected clips are already generated.', 'info');
      this.changeDetector.markForCheck();
      return;
    }

    // Pre-validate timing ranges
    for (const clip of clipsToGenerate) {
      const err = this.timingError(clip, this.source.duration);
      if (err) {
        this.showMessage(`Cannot generate: Short ${clip.id} has an invalid range (${err})`, 'error');
        this.changeDetector.markForCheck();
        return;
      }
    }
    for (const reel of reelsToGenerate) {
      const err = this.instagramRangeError(reel);
      if (err) {
        this.showMessage(`Cannot generate: Reel ${reel.id} has an invalid range (${err})`, 'error');
        this.changeDetector.markForCheck();
        return;
      }
    }

    this.isGeneratingAll = true;
    this.generatingAllProgress = 0;
    this.generatingAllTotal = totalCount;
    this.showMessage(`Generating details for ${totalCount} clip(s) with AI…`, 'info');
    this.changeDetector.markForCheck();

    try {
      for (const clip of clipsToGenerate) {
        this.generatingAllProgress++;
        this.showMessage(
          `Generating AI details (${this.generatingAllProgress} of ${this.generatingAllTotal}): Analyzing Short ${clip.id}…`,
          'info'
        );
        this.changeDetector.markForCheck();
        await this.generateClip(clip);
      }

      for (const reel of reelsToGenerate) {
        this.generatingAllProgress++;
        this.showMessage(
          `Generating AI details (${this.generatingAllProgress} of ${this.generatingAllTotal}): Analyzing Reel ${reel.id}…`,
          'info'
        );
        this.changeDetector.markForCheck();
        await this.generateReel(reel);
      }

      this.showMessage(`Successfully generated details for all ${totalCount} clip(s).`, 'success');
    } catch {
      this.showMessage('Bulk generation completed with some issues. Check individual cards.', 'error');
    } finally {
      this.isGeneratingAll = false;
      this.generatingAllProgress = 0;
      this.generatingAllTotal = 0;
      this.changeDetector.markForCheck();
    }
  }

  get validInstagramRanges(): boolean {
    return this.reels.every((reel) => this.instagramRangeError(reel) === '');
  }

  get hasFailedClips(): boolean {
    return this.clips.some((clip) => clip.youtubeState === 'failed') ||
      this.reels.some((reel) => reel.state === 'failed');
  }

  get allUploadsComplete(): boolean {
    return this.clips.length + this.reels.length > 0 &&
      this.clips.every((clip) => clip.youtubeState === 'uploaded') &&
      this.reels.every((reel) => reel.state === 'uploaded');
  }

  /**
   * Pre-loads occupied upload and scheduled slots from the YouTube channel / local registry.
   */
  loadOccupiedSlots(): void {
    this.http.get<NextSlotsResponse>('/api/youtube/next-slots', {
      params: new HttpParams().set('count', '1'),
    }).subscribe({
      next: (response) => {
        if (response?.occupied && Array.isArray(response.occupied)) {
          this.channelOccupiedSlots = response.occupied;
        }
        if (response && typeof response.liveSynced === 'boolean') {
          this.youtubeHasReadScope = response.liveSynced;
        }
        // Automatically re-align any un-uploaded, non-custom clips to the earliest available gap
        if (this.step === 2 && !this.busy && this.clips.length > 0) {
          const nonCustom = this.clips.filter((c) => !c.customPublishAt && c.youtubeState !== 'uploaded');
          if (nonCustom.length > 0) {
            this.assignNextSlots(nonCustom);
          }
        }
        this.changeDetector.markForCheck();
      },
      error: () => {},
    });
  }

  onPublishTimeManualChange(clip: Clip): void {
    clip.customPublishAt = true;
    this.changeDetector.markForCheck();
  }

  /**
   * Synchronously calculates the next available local slot in IST (06:00, 13:00, 19:00).
   * Ensures instant, zero-delay assignment in the UI when adding or initializing clips.
   * Takes both previously occupied slots on the channel and clips already in the UI into account.
   */
  calculateLocalNextSlot(excludedSlots: string[] = []): string {
    const targetHours = [6, 13, 19];
    const allExcluded = [...this.channelOccupiedSlots, ...excludedSlots];
    const excludedKeys = new Set(
      allExcluded
        .filter(Boolean)
        .map((s) => s.replace(' ', 'T').slice(0, 13))
    );

    const now = new Date();
    // Safety buffer: 15 minutes
    const minTime = new Date(now.getTime() + 15 * 60 * 1000);

    const checkDate = new Date(now);
    checkDate.setMinutes(0, 0, 0);

    for (let dayOffset = 0; dayOffset < 180; dayOffset++) {
      for (const hour of targetHours) {
        const candidate = new Date(checkDate);
        candidate.setHours(hour, 0, 0, 0);

        if (candidate <= minTime) {
          continue;
        }

        const year = candidate.getFullYear();
        const month = String(candidate.getMonth() + 1).padStart(2, '0');
        const day = String(candidate.getDate()).padStart(2, '0');
        const hourStr = String(candidate.getHours()).padStart(2, '0');
        const slotKey = `${year}-${month}-${day}T${hourStr}`;

        if (!excludedKeys.has(slotKey)) {
          return `${slotKey}:00`;
        }
      }
      checkDate.setDate(checkDate.getDate() + 1);
    }

    return '';
  }

  /**
   * Assigns the next available scheduled slot to a single newly added Clip.
   * Performs an instant local assignment, then verifies/refines with the backend YouTube API.
   */
  assignNextSlot(clip: Clip): void {
    const existingSlots = this.clips
      .filter((c) => c.id !== clip.id && !!c.publishAt)
      .map((c) => c.publishAt);

    // 1. Instant local fallback assignment
    const localSlot = this.calculateLocalNextSlot(existingSlots);
    if (localSlot) {
      clip.publishAt = localSlot;
      this.changeDetector.markForCheck();
    }

    // 2. Query backend to check YouTube channel uploads for existing booked slots/gaps
    let params = new HttpParams().set('count', '1');
    for (const ex of existingSlots) {
      params = params.append('exclude', ex);
    }

    this.http.get<NextSlotsResponse>(`/api/youtube/next-slots`, { params }).subscribe({
      next: (response) => {
        if (response?.occupied && Array.isArray(response.occupied)) {
          this.channelOccupiedSlots = response.occupied;
        }
        if (response && response.slots && response.slots.length > 0) {
          clip.publishAt = response.slots[0].localInput;
          this.changeDetector.markForCheck();
        }
      },
      error: () => {
        // Keep the local fallback slot; fail gracefully
      },
    });
  }

  /**
   * Batch assigns chronological next available slots to a list of clips.
   */
  assignNextSlots(clipsToAssign?: Clip[]): void {
    const targetClips = clipsToAssign ?? this.clips.filter((c) => !c.customPublishAt && c.youtubeState !== 'uploaded');
    if (!targetClips || targetClips.length === 0) {
      return;
    }

    // 1. Existing slots assigned to other clips (e.g. custom or already uploaded ones)
    const existingAssigned: string[] = this.clips
      .filter((c) => !targetClips.includes(c) && !!c.publishAt)
      .map((c) => c.publishAt);

    // Instant local assignment for each clip in sequence
    const assignedSoFar = [...existingAssigned];
    for (const clip of targetClips) {
      const slot = this.calculateLocalNextSlot(assignedSoFar);
      if (slot) {
        clip.publishAt = slot;
        assignedSoFar.push(slot);
      }
    }
    this.changeDetector.markForCheck();

    // 2. Refine with YouTube API backend
    let params = new HttpParams().set('count', String(targetClips.length));
    for (const ex of existingAssigned) {
      params = params.append('exclude', ex);
    }

    this.http.get<NextSlotsResponse>(`/api/youtube/next-slots`, { params }).subscribe({
      next: (response) => {
        if (response?.occupied && Array.isArray(response.occupied)) {
          this.channelOccupiedSlots = response.occupied;
        }
        if (response && typeof response.liveSynced === 'boolean') {
          this.youtubeHasReadScope = response.liveSynced;
        }
        if (response && response.slots) {
          targetClips.forEach((clip, idx) => {
            if (response.slots[idx] && !clip.customPublishAt) {
              clip.publishAt = response.slots[idx].localInput;
            }
          });
          this.changeDetector.markForCheck();
        }
      },
      error: () => {
        // Keep local fallback slots
      },
    });
  }

  /**
   * Re-syncs / auto-schedules all current Shorts sequentially with gap-filling.
   */
  autoScheduleAllShorts(): void {
    if (this.clips.length === 0) {
      this.showMessage('No YouTube Shorts available to schedule.', 'info');
      return;
    }
    this.isAutoScheduling = true;
    this.showMessage('Calculating optimal schedule slots (6 AM, 1 PM, 7 PM IST)…', 'info');

    this.http.get<NextSlotsResponse>(`/api/youtube/next-slots`, {
      params: new HttpParams().set('count', String(this.clips.length)),
    }).subscribe({
      next: (response) => {
        this.isAutoScheduling = false;
        if (response?.occupied && Array.isArray(response.occupied)) {
          this.channelOccupiedSlots = response.occupied;
        }
        if (response && response.slots) {
          this.clips.forEach((clip, idx) => {
            if (response.slots[idx]) {
              clip.publishAt = response.slots[idx].localInput;
            }
          });
          const sourceText = response.youtubeConnected
            ? 'Synced with YouTube channel'
            : 'Scheduled based on local calendar';
          this.showMessage(`Successfully scheduled ${this.clips.length} Short(s) (${sourceText}).`, 'success');
        } else {
          this.assignNextSlots(this.clips);
          this.showMessage('Scheduled slots using local calendar.', 'success');
        }
        this.changeDetector.markForCheck();
      },
      error: () => {
        this.isAutoScheduling = false;
        this.assignNextSlots(this.clips);
        this.showMessage('Scheduled slots using local calendar.', 'info');
        this.changeDetector.markForCheck();
      },
    });
  }

  formatSlotDisplay(dateStr: string): string {
    if (!dateStr) return '';
    try {
      const d = new Date(dateStr);
      if (isNaN(d.getTime())) return dateStr;
      return (
        d.toLocaleString('en-IN', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }) + ' IST'
      );
    } catch {
      return dateStr;
    }
  }

  get overallProgressPercent(): number {
    const itemProgress = this.clips.map((clip) =>
      clip.youtubeState === 'uploaded' || clip.youtubeState === 'failed' ? 100 : clip.progressPercent,
    );
    itemProgress.push(...this.reels.map((reel) =>
      reel.state === 'uploaded' || reel.state === 'failed' ? 100 : reel.progressPercent,
    ));
    if (!itemProgress.length) {
      return 0;
    }
    return Math.round(itemProgress.reduce((total, percent) => total + percent, 0) / itemProgress.length);
  }

  refreshYoutubeStatus(): void {
    this.http.get<{ connected: boolean; configured: boolean; hasReadScope?: boolean }>('/api/youtube/status').subscribe({
      next: (status) => {
        if (!status || typeof status.connected !== 'boolean' || typeof status.configured !== 'boolean') {
          this.youtubeConnected = false;
          this.youtubeConfigured = false;
          this.youtubeHasReadScope = false;
          this.changeDetector.markForCheck();
          return;
        }
        this.youtubeConnected = status.connected;
        this.youtubeConfigured = status.configured;
        this.youtubeHasReadScope = !!status.hasReadScope;
        this.loadOccupiedSlots();
        this.changeDetector.markForCheck();
      },
      error: () => {
        this.youtubeConnected = false;
        this.youtubeConfigured = false;
        this.youtubeHasReadScope = false;
        this.changeDetector.markForCheck();
      },
    });
  }

  refreshInstagramStatus(): void {
    this.http.get<InstagramStatus>('/api/instagram/status').subscribe({
      next: (status) => {
        if (!status ||
          typeof status.configured !== 'boolean' ||
          typeof status.accountConnected !== 'boolean' ||
          typeof status.connected !== 'boolean' ||
          typeof status.hostingConfigured !== 'boolean') {
          this.instagramConnected = false;
          this.instagramAccountConnected = false;
          this.instagramConfigured = false;
          this.instagramHostingConfigured = false;
          this.instagramUsername = '';
          this.instagramError = 'The backend returned an invalid Instagram status. Restart the backend and try again.';
          this.changeDetector.markForCheck();
          return;
        }
        this.instagramConfigured = status.configured;
        this.instagramAccountConnected = status.accountConnected;
        this.instagramConnected = status.connected;
        this.instagramHostingConfigured = status.hostingConfigured;
        this.instagramUsername = typeof status.username === 'string' ? status.username : '';
        this.instagramError = typeof status.error === 'string' ? status.error : '';
        this.changeDetector.markForCheck();
      },
      error: (error: HttpErrorResponse) => {
        this.instagramConnected = false;
        this.instagramAccountConnected = false;
        this.instagramConfigured = false;
        this.instagramHostingConfigured = false;
        this.instagramUsername = '';
        this.instagramError = this.errorText(error, 'Could not check Instagram status.');
        this.changeDetector.markForCheck();
      },
    });
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    this.selectedFile = null;
    if (!file) {
      return;
    }
    const supportedExtensions = ['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi'];
    const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    if (!supportedExtensions.includes(extension)) {
      input.value = '';
      this.showMessage('Choose a supported video file: MP4, MOV, MKV, WebM, M4V, or AVI.', 'error');
      return;
    }
    if (file.size === 0) {
      input.value = '';
      this.showMessage('The selected video file is empty.', 'error');
      return;
    }
    if (file.size > 4 * 1024 ** 3) {
      input.value = '';
      this.showMessage('The video exceeds the 4 GB upload limit.', 'error');
      return;
    }
    this.clearMessage();
    this.selectedFile = file;
  }

  loadSource(): void {
    if (this.busy) {
      return;
    }
    this.clearMessage();
    if (this.sourceMode === 'youtube' && !this.rightsConfirmed) {
      this.showMessage('Confirm that you own or are authorized to reuse this video.', 'error');
      return;
    }
    if (this.sourceMode === 'local' && !this.selectedFile) {
      this.showMessage('Choose a video file first.', 'error');
      return;
    }

    let request: Observable<Source>;
    if (this.sourceMode === 'youtube') {
      request = this.http.post<Source>('/api/sources/youtube', {
        url: this.youtubeUrl.trim(),
        rights_confirmed: this.rightsConfirmed,
      });
    } else {
      const file = this.selectedFile;
      if (!file) {
        this.showMessage('Choose a video file first.', 'error');
        return;
      }
      request = this.uploadLocalFile(file);
    }

    this.busy = true;
    request.subscribe({
      next: (source) => {
        if (!this.isSource(source)) {
          this.busy = false;
          this.showMessage('The backend returned incomplete video information. Restart the backend and try again.', 'error');
          this.changeDetector.markForCheck();
          return;
        }
        this.source = source;
        const initialDuration = Math.min(30, source.duration);
        this.clipCount = 1;
        this.clips = [this.createClip(1, 0, initialDuration)];
        this.reels = [this.createReel(1, 0, initialDuration)];
        this.setStep(2);
        this.busy = false;
        this.showMessage(`Ready to configure clips from ${source.name}.`, 'success');
        this.changeDetector.markForCheck();
        this.assignNextSlots(this.clips);
      },
      error: (error: HttpErrorResponse) => {
        this.busy = false;
        this.showMessage(this.errorText(error), 'error');
        this.changeDetector.markForCheck();
      },
    });
  }

  private uploadLocalFile(file: File): Observable<Source> {
    const data = new FormData();
    data.append('file', file, file.name);
    return this.http.post<Source>('/api/sources/local', data);
  }

  setClipCount(value: number): void {
    const count = Math.min(20, Math.max(0, Math.floor(Number(value) || 0)));
    if (count === this.clips.length) {
      return;
    }
    this.clipCount = count;
    if (count === 0) {
      this.clips = [];
      return;
    }
    const duration = this.source?.duration ?? 60;
    const segmentLength = Math.min(60, duration / count);
    const oldClips = this.clips;
    this.clips = Array.from({ length: count }, (_, index) => {
      const start = Math.min(duration, index * duration / count);
      const end = Math.min(duration, start + segmentLength);
      const existing = oldClips[index];
      return existing
        ? {
            ...existing,
            id: index + 1,
            start: Number(start.toFixed(2)),
            end: Number(end.toFixed(2)),
            previewTime: Number(start.toFixed(2)),
          }
        : this.createClip(index + 1, start, end);
    });
    const nonCustom = this.clips.filter((c) => !c.customPublishAt && c.youtubeState !== 'uploaded');
    if (nonCustom.length > 0) {
      this.assignNextSlots(nonCustom);
    }
  }

  private createClips(count: number): Clip[] {
    const duration = this.source?.duration ?? 60;
    const segmentLength = Math.min(60, duration / count);
    return Array.from({ length: count }, (_, index) => {
      const start = Math.min(duration, index * duration / count);
      return this.createClip(index + 1, start, Math.min(duration, start + segmentLength));
    });
  }

  private createClip(id: number, start: number, end: number): Clip {
    return {
      id,
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      previewTime: Number(start.toFixed(2)),
      title: `Short ${id}`,
      description: '',
      tags: '',
      publishAt: '',
      customPublishAt: false,
      generated: false,
      aiLoading: false,
      state: 'ready',
      youtubeState: 'ready',
      progressId: this.createProgressId(),
      progressPercent: 0,
      progressStage: 'Waiting',
    };
  }

  private createReel(id: number, start: number = 0, end: number = 30): InstagramReel {
    const duration = this.source?.duration ?? 30;
    return {
      id,
      start: Number(start.toFixed(2)),
      end: Number(Math.min(end, duration).toFixed(2)),
      previewTime: Number(start.toFixed(2)),
      caption: '',
      shareToFeed: true,
      generated: false,
      aiLoading: false,
      state: 'waiting',
      progressId: this.createProgressId(),
      progressPercent: 0,
      progressStage: 'Waiting',
    };
  }

  addShort(): void {
    if (this.clips.length >= 20) {
      this.showMessage('You can add up to 20 YouTube Shorts.', 'error');
      return;
    }
    if (!this.source) {
      return;
    }
    const duration = this.source.duration;
    const newId = this.clips.length + 1;
    let start = 0;
    if (this.clips.length > 0) {
      const last = this.clips[this.clips.length - 1];
      if (last.end < duration) {
        start = Number(last.end.toFixed(2));
      }
    }
    const end = Number(Math.min(duration, start + 30).toFixed(2));
    const newClip = this.createClip(newId, start, end);
    this.clips.push(newClip);
    this.clipCount = this.clips.length;
    this.assignNextSlot(newClip);
    this.changeDetector.markForCheck();
  }

  deleteShort(clip: Clip): void {
    this.clips = this.clips
      .filter((item) => item !== clip)
      .map((item, index) => {
        const id = index + 1;
        return {
          ...item,
          id,
          title: item.title === `Short ${item.id}` ? `Short ${id}` : item.title,
        };
      });
    this.clipCount = this.clips.length;
    const nonCustom = this.clips.filter((c) => !c.customPublishAt && c.youtubeState !== 'uploaded');
    if (nonCustom.length > 0) {
      this.assignNextSlots(nonCustom);
    }
    this.changeDetector.markForCheck();
  }

  addReel(): void {
    if (this.reels.length >= 20) {
      this.showMessage('You can prepare up to 20 Instagram Reels.', 'error');
      return;
    }
    if (!this.source) {
      return;
    }
    const duration = this.source.duration;
    const newId = this.reels.length + 1;
    let start = 0;
    if (this.reels.length > 0) {
      const last = this.reels[this.reels.length - 1];
      if (last.end < duration) {
        start = Number(last.end.toFixed(2));
      }
    }
    const end = Number(Math.min(duration, start + 30).toFixed(2));
    this.reels.push(this.createReel(newId, start, end));
    this.changeDetector.markForCheck();
  }

  deleteReel(reel: InstagramReel): void {
    this.reels = this.reels
      .filter((item) => item !== reel)
      .map((item, index) => ({ ...item, id: index + 1 }));
    this.changeDetector.markForCheck();
  }

  seekTo(value: number): void {
    const video = document.querySelector<HTMLVideoElement>('#source-video');
    if (video) {
      video.currentTime = value;
      this.currentTime = value;
    }
  }

  seekFromInput(event: Event): void {
    this.seekTo(Number((event.target as HTMLInputElement).value));
  }

  updatePlayhead(event: Event): void {
    this.currentTime = (event.target as HTMLVideoElement).currentTime;
  }

  initializeClipPreview(clip: Clip, video: HTMLVideoElement): void {
    this.seekClipPreviewTo(clip, clip.start, video);
  }

  onClipPreviewPlay(clip: Clip, video: HTMLVideoElement): void {
    if (video.currentTime < clip.start || video.currentTime >= clip.end) {
      this.seekClipPreviewTo(clip, clip.start, video);
    }
  }

  updateClipPreviewTime(clip: Clip, event: Event, video: HTMLVideoElement): void {
    if (!video.paused && video.currentTime < clip.start) {
      video.pause();
      this.seekClipPreviewTo(clip, clip.start, video);
      return;
    }
    if (!video.paused && video.currentTime >= clip.end) {
      video.pause();
      this.seekClipPreviewTo(clip, clip.end, video);
    }
    clip.previewTime = video.currentTime;
  }

  private seekClipPreviewTo(clip: Clip, value: number, video: HTMLVideoElement): void {
    if (!Number.isFinite(value)) {
      return;
    }
    const duration = this.source?.duration ?? Number.MAX_SAFE_INTEGER;
    const start = Math.max(0, Math.min(duration, Number.isFinite(clip.start) ? clip.start : 0));
    const end = Math.max(start, Math.min(duration, Number.isFinite(clip.end) ? clip.end : start));
    const time = Math.max(start, Math.min(end, value));
    video.currentTime = time;
    clip.previewTime = time;
  }

  initializeReelPreview(reel: InstagramReel, video: HTMLVideoElement): void {
    this.seekReelPreviewTo(reel, reel.start, video);
  }

  onReelPreviewPlay(reel: InstagramReel, video: HTMLVideoElement): void {
    if (video.currentTime < reel.start || video.currentTime >= reel.end) {
      this.seekReelPreviewTo(reel, reel.start, video);
    }
  }

  updateReelPreviewTime(reel: InstagramReel, video: HTMLVideoElement): void {
    if (video.currentTime < reel.start) {
      video.pause();
      this.seekReelPreviewTo(reel, reel.start, video);
      return;
    }
    if (video.currentTime >= reel.end) {
      video.pause();
      this.seekReelPreviewTo(reel, reel.end, video);
      return;
    }
    reel.previewTime = video.currentTime;
  }

  private seekReelPreviewTo(reel: InstagramReel, value: number, video: HTMLVideoElement): void {
    if (!Number.isFinite(value)) {
      return;
    }
    const duration = this.source?.duration ?? Number.MAX_SAFE_INTEGER;
    const start = Math.max(0, Math.min(duration, Number.isFinite(reel.start) ? reel.start : 0));
    const end = Math.max(start, Math.min(duration, Number.isFinite(reel.end) ? reel.end : start));
    const time = Math.max(start, Math.min(end, value));
    video.currentTime = time;
    reel.previewTime = time;
  }

  updateClipBoundary(clip: Clip, boundary: 'start' | 'end', value: number): void {
    const duration = this.source?.duration ?? 0;
    if (!Number.isFinite(value)) {
      return;
    }
    const selectedTime = Math.max(0, Math.min(duration, Number(value)));
    if (boundary === 'start') {
      clip.start = selectedTime;
      if (clip.start >= clip.end - 1.0) {
        clip.end = Math.min(duration, Number((clip.start + 1.0).toFixed(2)));
        if (clip.end <= clip.start) {
          clip.start = Math.max(0, Number((clip.end - 1.0).toFixed(2)));
        }
      }
    } else {
      clip.end = selectedTime;
      if (clip.end <= clip.start + 1.0) {
        clip.start = Math.max(0, Number((clip.end - 1.0).toFixed(2)));
      }
    }
    clip.start = Number(clip.start.toFixed(2));
    clip.end = Number(clip.end.toFixed(2));
  }

  updateClipBoundaryFromInput(
    clip: Clip,
    boundary: 'start' | 'end',
    event: Event,
    video: HTMLVideoElement,
  ): void {
    const prevStart = clip.start;
    const prevEnd = clip.end;
    this.updateClipBoundary(
      clip,
      boundary,
      Number((event.target as HTMLInputElement).value),
    );
    if (clip.start !== prevStart || clip.end !== prevEnd) {
      this.onClipSelectionChanged(clip, boundary, video);
    }
  }

  updateClipTimeFromInput(
    clip: Clip,
    boundary: 'start' | 'end',
    value: number | null | undefined,
    video: HTMLVideoElement,
  ): void {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      return;
    }
    const duration = this.source?.duration ?? 0;
    const clamped = Math.max(0, Math.min(duration, Number(value)));
    if (boundary === 'start') {
      clip.start = Number(clamped.toFixed(2));
    } else {
      clip.end = Number(clamped.toFixed(2));
    }
    this.onClipSelectionChanged(clip, boundary, video);
  }

  private onClipSelectionChanged(
    clip: Clip,
    boundary: 'start' | 'end',
    video: HTMLVideoElement,
  ): void {
    if (clip.youtubeState === 'uploaded') {
      this.completedCount = Math.max(0, this.completedCount - 1);
    }
    clip.renderedId = undefined;
    clip.youtubeUrl = undefined;
    clip.youtubeError = undefined;
    clip.state = 'ready';
    clip.youtubeState = 'ready';
    clip.progressId = this.createProgressId();
    clip.progressPercent = 0;
    clip.progressStage = 'Waiting';
    video.pause();
    this.seekClipPreviewTo(clip, boundary === 'start' ? clip.start : clip.end, video);
  }

  updateReelBoundaryFromInput(
    reel: InstagramReel,
    boundary: 'start' | 'end',
    event: Event,
    video: HTMLVideoElement,
  ): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.updateReelBoundary(reel, boundary, value, video);
  }

  updateReelTimeFromInput(
    reel: InstagramReel,
    boundary: 'start' | 'end',
    value: number | null | undefined,
    video: HTMLVideoElement,
  ): void {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      return;
    }
    const duration = this.source?.duration ?? 0;
    const clamped = Math.max(0, Math.min(duration, Number(value)));
    if (boundary === 'start') {
      reel.start = Number(clamped.toFixed(2));
    } else {
      reel.end = Number(clamped.toFixed(2));
    }
    this.onInstagramSelectionChanged(reel, boundary, video);
  }

  private updateReelBoundary(
    reel: InstagramReel,
    boundary: 'start' | 'end',
    value: number,
    video: HTMLVideoElement,
  ): void {
    const duration = this.source?.duration ?? 0;
    if (!Number.isFinite(value) || duration <= 0) {
      return;
    }

    const selectedTime = Math.max(0, Math.min(duration, value));
    if (boundary === 'start') {
      reel.start = selectedTime;
      if (reel.start >= reel.end - 1.0) {
        reel.end = Math.min(duration, Number((reel.start + 1.0).toFixed(2)));
        if (reel.end <= reel.start) {
          reel.start = Math.max(0, Number((reel.end - 1.0).toFixed(2)));
        }
      }
    } else {
      reel.end = selectedTime;
      if (reel.end <= reel.start + 1.0) {
        reel.start = Math.max(0, Number((reel.end - 1.0).toFixed(2)));
      }
    }

    reel.start = Number(reel.start.toFixed(2));
    reel.end = Number(reel.end.toFixed(2));
    this.onInstagramSelectionChanged(reel, boundary, video);
  }

  onInstagramSelectionChanged(
    reel: InstagramReel,
    boundary: 'start' | 'end',
    video: HTMLVideoElement,
  ): void {
    if (reel.state === 'uploaded') {
      this.completedCount = Math.max(0, this.completedCount - 1);
    }
    reel.renderedId = undefined;
    reel.progressId = this.createProgressId();
    reel.progressPercent = 0;
    reel.progressStage = 'Waiting';
    reel.fileName = undefined;
    reel.folder = undefined;
    reel.downloadUrl = undefined;
    reel.mediaId = undefined;
    reel.permalink = undefined;
    reel.permalinkWarning = undefined;
    reel.cleanupWarning = undefined;
    reel.state = 'waiting';
    reel.error = undefined;
    video.pause();
    this.seekReelPreviewTo(reel, boundary === 'start' ? reel.start : reel.end, video);
  }

  onInstagramPublishOptionsChanged(reel: InstagramReel): void {
    if (reel.state === 'uploaded') {
      this.completedCount = Math.max(0, this.completedCount - 1);
      reel.state = 'waiting';
      reel.mediaId = undefined;
      reel.permalink = undefined;
      reel.permalinkWarning = undefined;
      reel.cleanupWarning = undefined;
      reel.progressId = this.createProgressId();
      reel.progressPercent = 0;
      reel.progressStage = 'Waiting';
      reel.error = undefined;
    }
  }

  connectYoutube(): void {
    if (this.connectingYoutube || this.busy) {
      return;
    }
    this.clearMessage();
    this.connectingYoutube = true;
    this.http.get<{ authorizationUrl: string }>('/api/youtube/auth-url').subscribe({
      next: ({ authorizationUrl }) => {
        if (!this.isSafeAuthorizationUrl(authorizationUrl)) {
          this.connectingYoutube = false;
          this.showMessage('The backend returned an invalid Google authorization link. Check the OAuth configuration.', 'error');
          this.changeDetector.markForCheck();
          return;
        }
        window.location.assign(authorizationUrl);
      },
      error: (error: HttpErrorResponse) => {
        this.connectingYoutube = false;
        this.showMessage(this.errorText(error), 'error');
        this.changeDetector.markForCheck();
      },
    });
  }

  async publishShorts(): Promise<void> {
    if (this.busy) {
      if (this.publishDiscarded) {
        this.setStep(3);
        this.publishDiscarded = false;
        this.publishNavigationGuard = true;
        window.history.pushState({ clipflowPublish: true }, '', window.location.href);
        this.clearMessage();
        this.changeDetector.markForCheck();
      }
      return;
    }
    if (!this.source || !this.canPublish) {
      this.showMessage(
        this.publishDisabledReason || 'Check each Short details and every Instagram Reel range before continuing.',
        'error',
      );
      return;
    }
    if (!this.clips.length && !this.reels.length) {
      this.showMessage('Add at least one YouTube Short or Instagram Reel before publishing.', 'error');
      return;
    }
    if (this.clips.length && !this.youtubeConnected) {
      this.showMessage('Connect YouTube before publishing.', 'error');
      return;
    }
    if (this.reels.length && (!this.instagramAccountConnected || !this.instagramHostingConfigured)) {
      this.showMessage(
        this.instagramError || 'Configure Instagram publishing before uploading Reels.',
        'error',
      );
      return;
    }
    this.busy = true;
    this.publishCancelled = false;
    for (const clip of this.clips) {
      if (clip.youtubeState !== 'uploaded') {
        clip.progressId = this.createProgressId();
        clip.progressPercent = clip.renderedId ? 50 : 0;
        clip.progressStage = clip.renderedId ? 'Rendered' : 'Waiting';
      }
    }
    for (const reel of this.reels) {
      if (reel.state !== 'uploaded') {
        reel.progressId = this.createProgressId();
        reel.progressPercent = 0;
        reel.progressStage = 'Waiting';
      }
    }
    this.completedCount = this.clips.reduce((count, clip) =>
      count + Number(clip.youtubeState === 'uploaded'), 0) +
      this.reels.filter((reel) => reel.state === 'uploaded').length;
    this.setStep(3);
    this.publishNavigationGuard = true;
    this.publishDiscarded = false;
    window.history.pushState({ clipflowPublish: true }, '', window.location.href);
    this.clearMessage();

    let unexpectedFailure = '';
    try {
      const instagramTask = this.prepareInstagramReels();
      for (const clip of this.clips) {
        if (this.publishCancelled || clip.youtubeState === 'uploaded') {
          continue;
        }

        try {
          if (!clip.renderedId) {
            clip.state = 'rendering';
            this.changeDetector.markForCheck();
            const stopPolling = this.startProgressPolling(clip.progressId, (progress) => {
              clip.progressPercent = progress.percent;
              clip.progressStage = progress.stage;
              this.changeDetector.markForCheck();
            });
            let rendered: RenderedClip;
            try {
              rendered = await firstValueFrom(this.http.post<RenderedClip>('/api/shorts/render', {
                sourceId: this.source.id,
                progressId: clip.progressId,
                start: clip.start,
                end: clip.end,
                resizeMode: this.resizeMode,
              }));
            } finally {
              stopPolling();
            }
            if (!rendered || typeof rendered.id !== 'string' || !/^[a-f0-9]{32}$/i.test(rendered.id)) {
              throw new Error('The backend returned an invalid rendered clip. Try rendering again.');
            }
            clip.renderedId = rendered.id;
            clip.progressPercent = 50;
            clip.progressStage = 'Rendered';
          }
          if (this.publishCancelled) {
            clip.state = 'ready';
            clip.progressPercent = 100;
            clip.progressStage = 'Canceled';
            continue;
          }
          if (!clip.renderedId) {
            throw new Error('The rendered Short is not available for upload.');
          }

          clip.youtubeState = 'uploading';
          clip.youtubeError = undefined;
          clip.state = 'ready';
          this.changeDetector.markForCheck();
          await this.uploadToYoutube(clip);
        } catch (error) {
          clip.state = 'ready';
          if (this.publishCancelled) {
            clip.progressStage = 'Canceled';
            clip.youtubeError = undefined;
          } else {
            clip.youtubeState = 'failed';
            clip.progressPercent = 100;
            clip.progressStage = 'Failed';
            clip.youtubeError = this.errorText(error);
          }
          this.changeDetector.markForCheck();
        }
        if (this.publishCancelled) {
          break;
        }
      }
      await instagramTask;
    } catch (error) {
      unexpectedFailure = this.errorText(error);
    } finally {
      this.busy = false;
      this.publishNavigationGuard = false;
      this.publishDiscarded = false;
      this.changeDetector.markForCheck();
    }

    if (unexpectedFailure) {
      this.showMessage(unexpectedFailure, 'error');
      this.changeDetector.markForCheck();
      return;
    }

    if (this.publishCancelled) {
      this.showMessage('Publishing canceled. You can review your details or start again.', 'info');
      this.changeDetector.markForCheck();
      return;
    }

    const failures = this.clips.filter((clip) => clip.youtubeState === 'failed').length +
      this.reels.filter((reel) => reel.state === 'failed').length;
    if (failures === 0) {
      this.showMessage(
        this.clips.length && this.reels.length
          ? 'YouTube Shorts and Instagram Reels have been published.'
          : this.reels.length
            ? 'Instagram Reels have been published.'
            : 'YouTube uploads are complete.',
        'success',
      );
    } else {
      this.showMessage(`${this.completedCount} of ${this.clips.length + this.reels.length} items are ready; ${failures} failed. You can retry.`, 'error');
    }
    this.changeDetector.markForCheck();
  }

  private async prepareInstagramReels(): Promise<void> {
    for (const reel of this.reels) {
      if (!this.publishCancelled && reel.state !== 'uploaded') {
        await this.prepareInstagramReel(reel);
      }
    }
  }

  private async prepareInstagramReel(reel: InstagramReel): Promise<void> {
    if (!this.source || reel.state === 'uploaded') {
      return;
    }
    try {
      if (!reel.renderedId) {
        reel.state = 'rendering';
        reel.error = undefined;
        this.changeDetector.markForCheck();
        const stopPolling = this.startProgressPolling(reel.progressId, (progress) => {
          reel.progressPercent = progress.percent;
          reel.progressStage = progress.stage;
          this.changeDetector.markForCheck();
        });
        let rendered: RenderedClip;
        try {
          rendered = await firstValueFrom(this.http.post<RenderedClip>('/api/shorts/render', {
            sourceId: this.source.id,
            progressId: reel.progressId,
            start: reel.start,
            end: reel.end,
            resizeMode: this.resizeMode,
            outputType: 'instagram_reel',
          }));
        } finally {
          stopPolling();
        }
        if (!this.isPreparedInstagramReel(rendered)) {
          throw new Error('The backend returned an invalid rendered Reel. Try rendering again.');
        }
        if (this.publishCancelled) {
          reel.state = 'canceled';
          reel.progressPercent = 100;
          reel.progressStage = 'Canceled';
          return;
        }
        reel.renderedId = rendered.id;
        reel.fileName = rendered.fileName;
        reel.folder = rendered.folder;
        reel.downloadUrl = rendered.downloadUrl;
      }

      if (this.publishCancelled) {
        reel.state = 'canceled';
        reel.progressPercent = 100;
        reel.progressStage = 'Canceled';
        return;
      }

      const renderedId = reel.renderedId;
      if (!renderedId) {
        throw new Error('The rendered Instagram Reel is not available. Render it again.');
      }
      reel.progressId = this.createProgressId();
      reel.state = 'uploading';
      reel.progressPercent = 5;
      reel.progressStage = 'Checking Instagram account';
      reel.error = undefined;
      this.changeDetector.markForCheck();
      const stopPolling = this.startProgressPolling(reel.progressId, (progress) => {
        reel.progressPercent = progress.percent;
        reel.progressStage = progress.stage;
        this.changeDetector.markForCheck();
      });
      let uploaded: InstagramUploadResult;
      try {
        uploaded = await firstValueFrom(this.http.post<InstagramUploadResult>('/api/instagram/upload', {
          renderedId,
          progressId: reel.progressId,
          caption: reel.caption.trim(),
          shareToFeed: reel.shareToFeed,
        }));
      } finally {
        stopPolling();
      }
      if (!this.isInstagramUploadResult(uploaded)) {
        throw new Error('Instagram returned an invalid publish response. Check your account before retrying.');
      }
      reel.state = 'uploaded';
      reel.mediaId = uploaded.mediaId;
      reel.permalink = uploaded.permalink ?? undefined;
      reel.permalinkWarning = uploaded.permalinkWarning;
      reel.cleanupWarning = uploaded.cleanupWarning;
      reel.progressPercent = 100;
      reel.progressStage = uploaded.cleanupWarning
        ? 'Published; temporary cleanup needs attention'
        : 'Published to Instagram';
      this.completedCount += 1;
    } catch (error) {
      if (this.publishCancelled) {
        reel.state = 'canceled';
        reel.progressPercent = 100;
        reel.progressStage = 'Canceled';
        reel.error = undefined;
      } else {
        if (error instanceof HttpErrorResponse && error.status === 404) {
          reel.renderedId = undefined;
          reel.fileName = undefined;
          reel.folder = undefined;
          reel.downloadUrl = undefined;
        }
        reel.state = 'failed';
        reel.progressPercent = 100;
        reel.progressStage = 'Failed';
        reel.error = this.errorText(
          error,
          'Could not publish the Instagram Reel. Check the account, permissions, and source range, then retry.',
        );
      }
    } finally {
      this.changeDetector.markForCheck();
    }
  }

  private async uploadToYoutube(clip: Clip): Promise<void> {
    const renderedId = clip.renderedId;
    if (!renderedId) {
      clip.youtubeState = 'failed';
      clip.youtubeError = 'The rendered Short is not available.';
      return;
    }
    try {
      clip.progressStage = 'Uploading to YouTube';
      const stopPolling = this.startProgressPolling(clip.progressId, (progress) => {
        clip.progressPercent = progress.percent;
        clip.progressStage = progress.stage;
        this.changeDetector.markForCheck();
      });
      let uploaded: UploadResult;
      try {
        uploaded = await firstValueFrom(this.http.post<UploadResult>('/api/youtube/upload', {
          renderedId,
          progressId: clip.progressId,
          title: clip.title.trim(),
          description: clip.description,
          tags: clip.tags
            .split(',')
            .map((tag) => tag.trim().replace(/^#+/, ''))
            .filter(Boolean)
            .slice(0, 25),
          publishAt: clip.publishAt ? new Date(clip.publishAt).toISOString() : null,
        }));
      } finally {
        stopPolling();
      }
      if (!this.isUploadResult(uploaded)) {
        throw new Error('YouTube returned an invalid upload response. Check your channel before retrying.');
      }
      clip.youtubeState = 'uploaded';
      clip.progressPercent = 100;
      clip.progressStage = 'Uploaded';
      clip.youtubeUrl = uploaded.url;
      if (clip.publishAt) {
        const occKey = clip.publishAt.replace('T', ' ').slice(0, 13);
        if (!this.channelOccupiedSlots.includes(occKey)) {
          this.channelOccupiedSlots.push(occKey);
        }
      }
      this.completedCount += 1;
    } catch (error) {
      if (this.publishCancelled) {
        clip.youtubeState = 'ready';
        clip.progressPercent = 100;
        clip.progressStage = 'Canceled';
        clip.youtubeError = undefined;
      } else {
        clip.youtubeState = 'failed';
        clip.progressPercent = 100;
        clip.progressStage = 'Failed';
        clip.youtubeError = this.errorText(error, 'YouTube upload failed. Check your connection and retry.');
      }
    } finally {
      this.changeDetector.markForCheck();
    }
  }

  private createProgressId(): string {
    return crypto.randomUUID().replaceAll('-', '');
  }

  private startProgressPolling(progressId: string, onProgress: (progress: TaskProgress) => void): () => void {
    let active = true;
    let consecutiveFailures = 0;
    let lastProgress: TaskProgress = {
      percent: 0,
      stage: 'Waiting for progress',
      status: 'running',
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription: Subscription | undefined;
    const retry = (): void => {
      consecutiveFailures += 1;
      if (active) {
        onProgress({
          ...lastProgress,
          stage: 'Reconnecting to progress…',
          status: 'running',
        });
        timer = setTimeout(poll, Math.min(400 * consecutiveFailures, 2000));
      }
    };
    const poll = (): void => {
      if (!active) {
        return;
      }
      subscription = this.http.get<TaskProgress>(`/api/progress/${progressId}`).subscribe({
        next: (progress) => {
          if (!Number.isInteger(progress?.percent) ||
            progress.percent < 0 ||
            progress.percent > 100 ||
            typeof progress.stage !== 'string' ||
            !['running', 'completed', 'failed', 'canceled'].includes(progress.status)) {
            retry();
            return;
          }
          consecutiveFailures = 0;
          lastProgress = progress;
          onProgress(progress);
          if (active && progress?.status === 'running') {
            timer = setTimeout(poll, 400);
          }
        },
        error: () => {
          retry();
        },
      });
    };
    poll();
    return () => {
      active = false;
      if (timer) {
        clearTimeout(timer);
      }
      subscription?.unsubscribe();
    };
  }

  retryFailed(): void {
    void this.publishShorts();
  }

  goToStep(step: 1 | 2): void {
    if (this.busy && !this.publishDiscarded) {
      return;
    }
    if (step === 1 || (step === 2 && this.source)) {
      this.setStep(step);
      this.clearMessage();
      this.changeDetector.markForCheck();
    }
  }

  private setStep(step: 1 | 2 | 3): void {
    this.step = step;
    if (this.contentWrap) {
      this.contentWrap.nativeElement.scrollTop = 0;
    }
  }

  formatTime(seconds: number): string {
    const safeSeconds = Math.max(0, Math.floor(seconds || 0));
    const hours = Math.floor(safeSeconds / 3600);
    const minutes = Math.floor((safeSeconds % 3600) / 60);
    const remainder = safeSeconds % 60;
    return [hours, minutes, remainder].map((part) => String(part).padStart(2, '0')).join(':');
  }

  instagramReelDisplayTitle(reel: InstagramReel): string {
    const caption = reel.caption.trim();
    const characters = Array.from(caption);
    return characters.length > 60
      ? `${characters.slice(0, 60).join('')}...`
      : caption || `Instagram Reel ${reel.id}`;
  }

  publishTimeError(clip: Clip): string {
    if (!clip.publishAt) {
      return '';
    }
    const publishTime = new Date(clip.publishAt);
    if (!Number.isFinite(publishTime.getTime())) {
      return 'Enter a valid publish date and time.';
    }
    return publishTime <= new Date() ? 'Publish time must be in the future.' : '';
  }

  timingError(clip: Clip, duration: number): string {
    if (!Number.isFinite(clip.start) || !Number.isFinite(clip.end)) {
      return 'Enter valid numeric start and end times.';
    }
    if (clip.start < 0) {
      return 'Start time cannot be negative.';
    }
    if (clip.end <= clip.start) {
      return 'End time must be later than the start time.';
    }
    if (clip.end > duration) {
      return `End time cannot exceed the source video duration (${this.durationLabel}).`;
    }
    if (clip.end - clip.start > 180) {
      return 'Each Short can be no longer than 3 minutes.';
    }
    return '';
  }

  instagramRangeError(reel: InstagramReel): string {
    if (!this.source ||
      !Number.isFinite(reel.start) ||
      !Number.isFinite(reel.end) ||
      reel.start < 0 ||
      reel.end > this.source.duration ||
      reel.end <= reel.start ||
      reel.end - reel.start < 3 ||
      reel.end - reel.start > 900) {
      return 'Choose a range from 3 seconds to 15 minutes within the source video.';
    }
    return '';
  }

  onSourcePreviewError(): void {
    this.showMessage('Could not load the video preview. Reload the source video and try again.', 'error');
    this.changeDetector.markForCheck();
  }

  private isSource(value: Source): boolean {
    return !!value &&
      typeof value.id === 'string' &&
      typeof value.name === 'string' &&
      Number.isFinite(value.duration) &&
      value.duration > 0 &&
      Number.isFinite(value.width) &&
      value.width > 0 &&
      Number.isFinite(value.height) &&
      value.height > 0 &&
      typeof value.previewUrl === 'string' &&
      value.previewUrl.startsWith('/api/sources/');
  }

  private isPreparedInstagramReel(value: RenderedClip): value is Required<RenderedClip> {
    return !!value &&
      typeof value.id === 'string' &&
      /^[a-f0-9]{32}$/i.test(value.id) &&
      typeof value.fileName === 'string' &&
      value.fileName === `instagram_reel_${value.id}.mp4` &&
      typeof value.folder === 'string' &&
      value.folder.length > 0 &&
      typeof value.downloadUrl === 'string' &&
      value.downloadUrl === `/api/exports/instagram-reels/${value.id}`;
  }

  private isInstagramUploadResult(value: InstagramUploadResult): boolean {
    return !!value &&
      typeof value.mediaId === 'string' &&
      /^[0-9]{1,32}$/.test(value.mediaId) &&
      typeof value.cleanupWarning === 'boolean' &&
      (value.permalink === undefined ||
        value.permalink === null ||
        this.isSafeInstagramPermalink(value.permalink)) &&
      (value.permalinkWarning === undefined || typeof value.permalinkWarning === 'boolean');
  }

  private isSafeInstagramPermalink(value: string): boolean {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' &&
        (url.hostname === 'instagram.com' || url.hostname === 'www.instagram.com') &&
        !url.username &&
        !url.password &&
        !url.port;
    } catch {
      return false;
    }
  }

  private isSafeAuthorizationUrl(value: string): boolean {
    if (typeof value !== 'string') {
      return false;
    }
    try {
      const authorizationUrl = new URL(value);
      return authorizationUrl.protocol === 'https:' &&
        authorizationUrl.hostname === 'accounts.google.com';
    } catch {
      return false;
    }
  }

  private isUploadResult(value: UploadResult): boolean {
    return !!value &&
      typeof value.videoId === 'string' &&
      /^[A-Za-z0-9_-]{11}$/.test(value.videoId) &&
      value.url === `https://www.youtube.com/shorts/${value.videoId}`;
  }

  private errorText(error: unknown, fallback = 'The request could not be completed. Please try again.'): string {
    if (!(error instanceof HttpErrorResponse)) {
      return error instanceof Error ? error.message : fallback;
    }
    if (error.status === 0) {
      return 'Cannot reach the backend. Check that it is running and try again.';
    }

    const payload: unknown = error.error;
    if (payload && typeof payload === 'object') {
      const response = payload as {
        detail?: unknown;
        errors?: unknown;
        requestId?: unknown;
      };
      const issues = Array.isArray(response.errors)
        ? response.errors
            .filter((issue): issue is ApiValidationIssue =>
              !!issue &&
              typeof issue === 'object' &&
              typeof (issue as ApiValidationIssue).message === 'string')
            .map((issue) => {
              const field = typeof issue.field === 'string' && issue.field !== 'request'
                ? `${issue.field}: `
                : '';
              return `${field}${issue.message}`;
            })
        : [];
      const detail = typeof response.detail === 'string'
        ? response.detail
        : Array.isArray(response.detail)
          ? response.detail
              .filter((item): item is { msg: string } =>
                !!item && typeof item === 'object' && typeof (item as { msg?: unknown }).msg === 'string')
              .map((item) => item.msg)
          : [];
      const message = [...issues, ...(typeof detail === 'string' ? [detail] : detail)].join(' ');
      if (message) {
        const requestId = typeof response.requestId === 'string' ? response.requestId : '';
        return error.status >= 500 && requestId ? `${message} (Reference: ${requestId})` : message;
      }
    }
    if (error.status === 413) {
      return 'The selected video is too large. The upload limit is 4 GB.';
    }
    if (error.status >= 500) {
      return 'The server could not complete this request. Try again; if it continues, contact support.';
    }
    return fallback;
  }

  private showMessage(text: string, type: 'error' | 'success' | 'info'): void {
    this.message = text;
    this.messageType = type;
  }

  private clearMessage(): void {
    this.message = '';
  }
}
