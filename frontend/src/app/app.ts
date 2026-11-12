import { HttpClient, HttpErrorResponse } from '@angular/common/http';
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

interface Clip {
  id: number;
  start: number;
  end: number;
  previewTime: number;
  title: string;
  description: string;
  tags: string;
  publishAt: string;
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
  state: 'waiting' | 'rendering' | 'ready' | 'failed' | 'canceled';
  progressId: string;
  progressPercent: number;
  progressStage: string;
  error?: string;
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
  step: 1 | 2 | 3 | 4 = 1;
  busy = false;
  connectingYoutube = false;
  youtubeConnected = false;
  youtubeConfigured = false;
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
  }

  @HostListener('window:focus')
  onWindowFocus(): void {
    this.refreshYoutubeStatus();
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
    if (this.step !== 4 || this.cancelDialogOpen) {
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
            ...this.reels.filter((reel) => reel.state !== 'ready').map((reel) => reel.progressId),
          ]
        : [];
      this.publishCancelled = operationInProgress;
      if (progressIds.length) {
        await firstValueFrom(this.http.post<{ cancelled: number }>('/api/tasks/cancel', { progressIds }));
      }
      this.publishNavigationGuard = false;
      this.publishDiscarded = operationInProgress;
      this.setStep(3);
      this.cancelDialogOpen = false;
      this.showMessage(
        operationInProgress
          ? 'Publishing canceled. An upload chunk already in progress may finish, but no further items will start.'
          : 'Returned to Add details.',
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
        ...this.reels.filter((reel) => reel.state !== 'ready').map((reel) => reel.progressId),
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
      state: 'ready',
      youtubeState: clip.youtubeState === 'uploaded' ? 'uploaded' : 'ready',
      progressStage: clip.youtubeState === 'uploaded' ? 'Uploaded' : 'Canceled',
    }));
    this.reels = parsed.reels.map((reel) => ({
      ...reel,
      previewTime: reel.start,
      state: reel.state === 'ready' ? 'ready' : reel.renderedId ? 'ready' : 'waiting',
      progressStage: reel.state === 'ready' || reel.renderedId ? 'Ready' : 'Canceled',
    }));
    this.clipCount = parsed.clipCount;
    this.resizeMode = parsed.resizeMode;
    this.completedCount = this.clips.filter((clip) => clip.youtubeState === 'uploaded').length +
      this.reels.filter((reel) => reel.state === 'ready').length;
    this.setStep(3);
    this.busy = false;
    this.publishNavigationGuard = false;
    this.publishDiscarded = false;
    this.publishCancelled = false;
    if (parsed.progressIds.length) {
      this.http.post<{ cancelled: number }>('/api/tasks/cancel', { progressIds: parsed.progressIds }).subscribe({
        next: () => this.showMessage(
          'Publishing was stopped and your details were restored. Check YouTube before retrying an upload that was in progress.',
          'info',
        ),
        error: () => this.showMessage(
          'Your details were restored, but the backend could not confirm cancellation. Check YouTube and backend status before retrying.',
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
    return this.clips.length > 0 && this.clips.every((clip) =>
      !this.timingError(clip, duration) &&
      clip.title.trim().length > 0 &&
      clip.title.trim().length <= 100 &&
      !this.publishTimeError(clip)
    );
  }

  get validClips(): boolean {
    return this.validTimings && this.validInstagramRanges;
  }

  get validInstagramRanges(): boolean {
    return this.reels.every((reel) => this.instagramRangeError(reel) === '');
  }

  get hasFailedClips(): boolean {
    return this.clips.some((clip) => clip.youtubeState === 'failed') ||
      this.reels.some((reel) => reel.state === 'failed');
  }

  get allUploadsComplete(): boolean {
    return this.clips.length > 0 &&
      this.clips.every((clip) => clip.youtubeState === 'uploaded') &&
      this.reels.every((reel) => reel.state === 'ready');
  }

  get overallProgressPercent(): number {
    if (!this.clips.length) {
      return 0;
    }
    const itemProgress = this.clips.map((clip) =>
      clip.youtubeState === 'uploaded' || clip.youtubeState === 'failed' ? 100 : clip.progressPercent,
    );
    itemProgress.push(...this.reels.map((reel) =>
      reel.state === 'ready' || reel.state === 'failed' ? 100 : reel.progressPercent,
    ));
    if (!itemProgress.length) {
      return 0;
    }
    return Math.round(itemProgress.reduce((total, percent) => total + percent, 0) / itemProgress.length);
  }

  refreshYoutubeStatus(): void {
    this.http.get<{ connected: boolean; configured: boolean }>('/api/youtube/status').subscribe({
      next: (status) => {
        if (!status || typeof status.connected !== 'boolean' || typeof status.configured !== 'boolean') {
          this.youtubeConnected = false;
          this.youtubeConfigured = false;
          this.showMessage('The backend returned an invalid YouTube status. Restart the backend and try again.', 'error');
          this.changeDetector.markForCheck();
          return;
        }
        this.youtubeConnected = status.connected;
        this.youtubeConfigured = status.configured;
        this.changeDetector.markForCheck();
      },
      error: () => {
        this.youtubeConnected = false;
        this.youtubeConfigured = false;
        this.showMessage('Could not check YouTube connection. Confirm the backend is running, then retry.', 'error');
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
        this.clipCount = 3;
        this.clips = this.createClips(this.clipCount);
        this.reels = [this.createReel(1)];
        this.setStep(2);
        this.busy = false;
        this.showMessage(`Ready to make Shorts from ${source.name}.`, 'success');
        this.changeDetector.markForCheck();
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
    const count = Math.min(20, Math.max(1, Math.floor(Number(value) || 1)));
    if (count === this.clips.length) {
      return;
    }
    this.clipCount = count;
    const duration = this.source?.duration ?? 60;
    const segmentLength = Math.min(60, duration / count);
    this.clips = Array.from({ length: count }, (_, index) => {
      const start = Math.min(duration, index * duration / count);
      const end = Math.min(duration, start + segmentLength);
      const existing = this.clips[index];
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
      state: 'ready',
      youtubeState: 'ready',
      progressId: this.createProgressId(),
      progressPercent: 0,
      progressStage: 'Waiting',
    };
  }

  private createReel(id: number): InstagramReel {
    return {
      id,
      start: 0,
      end: Math.min(30, this.source?.duration ?? 30),
      previewTime: 0,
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
    const newCount = this.clips.length + 1;
    this.clips = this.clips.map((clip, index) => ({
      ...clip,
      start: Number((duration * index / newCount).toFixed(2)),
      end: Number((duration * (index + 1) / newCount).toFixed(2)),
      previewTime: Number((duration * index / newCount).toFixed(2)),
    }));
    this.clips.push(this.createClip(
      newCount,
      Number((duration * (newCount - 1) / newCount).toFixed(2)),
      Number(duration.toFixed(2)),
    ));
    this.clipCount = this.clips.length;
    this.showMessage('The source has been split evenly across your Shorts. Review the ranges and metadata.', 'info');
  }

  deleteShort(clip: Clip): void {
    if (this.clips.length <= 1) {
      this.showMessage('At least one YouTube Short is required.', 'info');
      return;
    }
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
  }

  addReel(): void {
    if (this.reels.length >= 20) {
      this.showMessage('You can prepare up to 20 Instagram Reels.', 'error');
      return;
    }
    const id = this.reels.length + 1;
    this.reels = [...this.reels, this.createReel(id)];
  }

  deleteReel(reel: InstagramReel): void {
    this.reels = this.reels
      .filter((item) => item !== reel)
      .map((item, index) => ({ ...item, id: index + 1 }));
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
    video.currentTime = clip.start;
    clip.previewTime = clip.start;
  }

  onClipPreviewPlay(clip: Clip, video: HTMLVideoElement): void {
    video.currentTime = clip.start;
    clip.previewTime = clip.start;
  }

  updateClipPreviewTime(clip: Clip, event: Event, video: HTMLVideoElement): void {
    if (!video.paused && video.currentTime >= clip.end) {
      video.pause();
      video.currentTime = clip.end;
    }
    clip.previewTime = video.currentTime;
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
    const clipLength = clip.end - clip.start;
    const selectedTime = Math.max(0, Math.min(duration, Number(value)));
    if (boundary === 'start') {
      clip.start = selectedTime;
      if (clip.start >= clip.end) {
        clip.end = Math.min(duration, clip.start + clipLength);
        if (clip.end <= clip.start) {
          clip.start = Math.max(0, clip.end - clipLength);
        }
      }
    } else {
      clip.end = selectedTime;
      if (clip.end <= clip.start) {
        clip.start = Math.max(0, clip.end - clipLength);
        if (clip.end <= clip.start) {
          clip.end = Math.min(duration, clip.start + clipLength);
        }
      }
    }
    clip.start = Number(clip.start.toFixed(2));
    clip.end = Number(clip.end.toFixed(2));
  }

  updateClipBoundaryFromInput(clip: Clip, boundary: 'start' | 'end', event: Event): void {
    this.updateClipBoundary(
      clip,
      boundary,
      Number((event.target as HTMLInputElement).value),
    );
  }

  updateReelBoundaryFromInput(
    reel: InstagramReel,
    boundary: 'start' | 'end',
    event: Event,
    video: HTMLVideoElement,
  ): void {
    const duration = this.source?.duration ?? 0;
    const value = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(value) || duration <= 0) {
      return;
    }

    const minimumLength = Math.min(3, duration);
    const reelLength = reel.end - reel.start;
    const lengthToPreserve = Math.max(
      minimumLength,
      Number.isFinite(reelLength) ? reelLength : minimumLength,
    );
    const selectedTime = Math.max(0, Math.min(duration, value));
    if (boundary === 'start') {
      reel.start = selectedTime;
      if (reel.start > reel.end - minimumLength) {
        reel.end = Math.min(duration, reel.start + lengthToPreserve);
        if (reel.end - reel.start < minimumLength) {
          reel.start = Math.max(0, reel.end - minimumLength);
        }
      }
    } else {
      reel.end = selectedTime;
      if (reel.end < reel.start + minimumLength) {
        reel.start = Math.max(0, reel.end - lengthToPreserve);
        if (reel.end - reel.start < minimumLength) {
          reel.end = Math.min(duration, reel.start + minimumLength);
        }
      }
    }

    reel.start = Number(reel.start.toFixed(2));
    reel.end = Number(reel.end.toFixed(2));
    this.onInstagramSelectionChanged(reel, video);
  }

  onInstagramSelectionChanged(reel: InstagramReel, video: HTMLVideoElement): void {
    if (reel.state === 'ready') {
      this.completedCount = Math.max(0, this.completedCount - 1);
    }
    reel.renderedId = undefined;
    reel.progressId = this.createProgressId();
    reel.progressPercent = 0;
    reel.progressStage = 'Waiting';
    reel.fileName = undefined;
    reel.folder = undefined;
    reel.downloadUrl = undefined;
    reel.state = 'waiting';
    reel.error = undefined;
    this.seekReelPreviewTo(reel, reel.start, video);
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
        this.setStep(4);
        this.publishDiscarded = false;
        this.publishNavigationGuard = true;
        window.history.pushState({ clipflowPublish: true }, '', window.location.href);
        this.clearMessage();
        this.changeDetector.markForCheck();
      }
      return;
    }
    if (!this.source || !this.validClips) {
      this.showMessage('Check each Short’s details and every Instagram Reel range before continuing.', 'error');
      return;
    }
    if (!this.youtubeConnected) {
      this.showMessage('Connect YouTube before publishing.', 'error');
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
      if (reel.state !== 'ready') {
        reel.progressId = this.createProgressId();
        reel.progressPercent = 0;
        reel.progressStage = 'Waiting';
      }
    }
    this.completedCount = this.clips.reduce((count, clip) =>
      count + Number(clip.youtubeState === 'uploaded'), 0) +
      this.reels.filter((reel) => reel.state === 'ready').length;
    this.setStep(4);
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
        this.reels.length
          ? 'YouTube uploads are complete and all Instagram Reels are ready in their local folder.'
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
      if (!this.publishCancelled && reel.state !== 'ready') {
        await this.prepareInstagramReel(reel);
      }
    }
  }

  private async prepareInstagramReel(reel: InstagramReel): Promise<void> {
    if (!this.source || reel.state === 'ready') {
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

      reel.state = 'ready';
      reel.progressPercent = 100;
      reel.progressStage = 'Ready';
      this.completedCount += 1;
    } catch (error) {
      if (this.publishCancelled) {
        reel.state = 'canceled';
        reel.progressPercent = 100;
        reel.progressStage = 'Canceled';
        reel.error = undefined;
      } else {
        reel.state = 'failed';
        reel.progressPercent = 100;
        reel.progressStage = 'Failed';
        reel.error = this.errorText(error, 'Could not prepare the Instagram Reel. Check the source range and retry.');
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
          tags: clip.tags.split(',').map((tag) => tag.trim()).filter(Boolean),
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

  goToStep(step: 1 | 2 | 3): void {
    const returningToTimingAfterDiscard =
      this.busy && this.publishDiscarded && this.step === 3 && step === 2;
    if (this.busy && !returningToTimingAfterDiscard) {
      return;
    }
    if (step === 1 || (step === 2 && this.source) || (step === 3 && this.source)) {
      this.setStep(step);
      this.clearMessage();
    }
  }

  private setStep(step: 1 | 2 | 3 | 4): void {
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
