'use strict';

(() => {
  const api = window.clipflow;

  const MAX_SHORT_SECONDS = 180;
  const MAX_VIDEO_SECONDS = 43200;
  const MIN_INSTAGRAM_REEL_SECONDS = 3;
  const MAX_INSTAGRAM_REEL_SECONDS = 900;
  const MAX_CLIPS_PER_TYPE = 20;

  const state = {
    step: 1,
    sourceMode: 'youtube',
    youtubeUrl: '',
    rightsConfirmed: false,
    localFilePath: '',
    localFileName: '',
    quickWebmMode: false,

    source: null,
    availableLogos: [],
    defaultLogoId: 'default-logo',
    logoUploading: false,

    clips: [],
    reels: [],
    quickClips: [],
    nextShortId: 1,
    nextReelId: 1,
    nextQuickId: 1,

    youtubeConfigured: false,
    youtubeConnected: false,
    youtubeHasReadScope: false,
    connectingYoutube: false,

    instagramConfigured: false,
    instagramAccountConnected: false,
    instagramHostingConfigured: false,
    instagramError: '',

    busy: false,
    isGeneratingAll: false,
    generatingAllProgress: 0,
    generatingAllTotal: 0,
    isSavingLocally: false,
    localSaveProgress: 0,
    localSaveTotal: 0,

    activeProgressMap: new Map(),
    occupiedSlots: [],
    paths: null,
    tools: null,
  };

  const el = {
    navStep1: document.getElementById('nav-step-1'),
    navStep2: document.getElementById('nav-step-2'),
    navStep3: document.getElementById('nav-step-3'),
    navStep3Label: document.getElementById('nav-step-3-label'),
    topbarBreadcrumb: document.getElementById('topbar-breadcrumb'),
    toolsChip: document.getElementById('tools-chip'),
    toolsBanner: document.getElementById('tools-banner'),
    toolsBannerText: document.getElementById('tools-banner-text'),
    noticeBanner: document.getElementById('notice-banner'),
    noticeIcon: document.getElementById('notice-icon'),
    noticeText: document.getElementById('notice-text'),
    sourcePill: document.getElementById('source-pill'),
    sourcePillName: document.getElementById('source-pill-name'),

    ytDot: document.getElementById('yt-dot'),
    ytStatusTitle: document.getElementById('yt-status-title'),
    ytStatusSub: document.getElementById('yt-status-sub'),
    igDot: document.getElementById('ig-dot'),
    igStatusTitle: document.getElementById('ig-status-title'),
    igStatusSub: document.getElementById('ig-status-sub'),
    btnSidebarYoutube: document.getElementById('btn-sidebar-youtube'),

    viewStep1: document.getElementById('view-step-1'),
    viewStep2Quick: document.getElementById('view-step-2-quick'),
    viewStep2Studio: document.getElementById('view-step-2-studio'),
    viewStep3Quick: document.getElementById('view-step-3-quick'),
    viewStep3Publish: document.getElementById('view-step-3-publish'),

    tabYoutube: document.getElementById('tab-source-youtube'),
    tabLocal: document.getElementById('tab-source-local'),
    panelYoutube: document.getElementById('panel-source-youtube'),
    panelLocal: document.getElementById('panel-source-local'),
    inputYoutubeUrl: document.getElementById('input-youtube-url'),
    chkRights: document.getElementById('chk-rights'),
    localDropzone: document.getElementById('local-dropzone'),
    localFileLabel: document.getElementById('local-file-label'),
    chkQuickWebm: document.getElementById('chk-quick-webm'),
    btnContinueSource: document.getElementById('btn-continue-source'),

    quickCountLabel: document.getElementById('quick-count-label'),
    quickClipsStack: document.getElementById('quick-clips-stack'),
    quickFooterCount: document.getElementById('quick-footer-count'),
    btnAddQuickClip: document.getElementById('btn-add-quick-clip'),
    btnQuickChangeVideo: document.getElementById('btn-quick-change-video'),
    btnQuickBack1: document.getElementById('btn-quick-back-1'),
    btnExtractQuick: document.getElementById('btn-extract-quick'),

    shortsCountLabel: document.getElementById('shorts-count-label'),
    shortsStack: document.getElementById('shorts-stack'),
    shortsFooterCount: document.getElementById('shorts-footer-count'),
    btnAddShort: document.getElementById('btn-add-short'),
    syncBanner: document.getElementById('sync-banner'),
    btnSyncReconnect: document.getElementById('btn-sync-reconnect'),

    reelsCountLabel: document.getElementById('reels-count-label'),
    reelsStack: document.getElementById('reels-stack'),
    reelsFooterCount: document.getElementById('reels-footer-count'),
    btnAddReel: document.getElementById('btn-add-reel'),
    instagramCallout: document.getElementById('instagram-callout'),
    btnGenerateReelsSubset: document.getElementById('btn-generate-reels-subset'),

    btnGenerateAllTop: document.getElementById('btn-generate-all-top'),
    btnGenerateAllBottom: document.getElementById('btn-generate-all-bottom'),
    btnStudioChangeVideo: document.getElementById('btn-studio-change-video'),
    btnStudioBack1: document.getElementById('btn-studio-back-1'),
    btnSaveLocalStep2: document.getElementById('btn-save-local-step2'),
    btnConnectYoutubeStep2: document.getElementById('btn-connect-youtube-step2'),
    btnPublishMain: document.getElementById('btn-publish-main'),
    publishDisabledHint: document.getElementById('publish-disabled-hint'),
    youtubeSetupCallout: document.getElementById('youtube-setup-callout'),

    quickOutputFolderPath: document.getElementById('quick-output-folder-path'),
    quickStep3Title: document.getElementById('quick-step3-title'),
    quickStep3Intro: document.getElementById('quick-step3-intro'),
    quickOverallLabel: document.getElementById('quick-overall-progress-label'),
    quickOverallBar: document.getElementById('quick-overall-progress-bar'),
    quickPublishList: document.getElementById('quick-publish-list'),
    btnOpenClipsTop: document.getElementById('btn-open-clips-top'),
    btnQuickCancel: document.getElementById('btn-quick-cancel'),
    btnQuickOpenFolder: document.getElementById('btn-quick-open-folder'),
    btnQuickBack2: document.getElementById('btn-quick-back-2'),
    btnQuickRetry: document.getElementById('btn-quick-retry'),
    btnQuickDone: document.getElementById('btn-quick-done'),

    publishStep3Title: document.getElementById('publish-step3-title'),
    publishStep3Intro: document.getElementById('publish-step3-intro'),
    publishOverallLabel: document.getElementById('publish-overall-progress-label'),
    publishOverallBar: document.getElementById('publish-overall-progress-bar'),
    publishList: document.getElementById('publish-list'),
    btnPublishCancel: document.getElementById('btn-publish-cancel'),
    btnPublishSaveLocal: document.getElementById('btn-publish-save-local'),
    btnPublishRetry: document.getElementById('btn-publish-retry'),
    btnPublishDone: document.getElementById('btn-publish-done'),

    cancelDialog: document.getElementById('cancel-dialog'),
    cancelDialogError: document.getElementById('cancel-dialog-error'),
    btnCancelDialogNo: document.getElementById('btn-cancel-dialog-no'),
    btnCancelDialogYes: document.getElementById('btn-cancel-dialog-yes'),

    localSaveDialog: document.getElementById('local-save-dialog'),
    localSaveSummary: document.getElementById('local-save-summary'),
    btnLocalSaveCloseX: document.getElementById('btn-local-save-close-x'),
    btnLocalSaveDone: document.getElementById('btn-local-save-done'),
  };

  function elCreate(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function showMessage(text, type = 'info') {
    if (!text) {
      el.noticeBanner.hidden = true;
      return;
    }
    el.noticeBanner.className = `notice ${type === 'error' ? 'notice-error' : type === 'success' ? 'notice-success' : ''}`;
    el.noticeIcon.textContent = type === 'error' ? '!' : type === 'success' ? '✓' : 'i';
    el.noticeText.textContent = text;
    el.noticeBanner.hidden = false;
  }

  function formatTime(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    const secInt = Math.floor(rem);
    const tenth = Math.floor((rem - secInt) * 10);
    return `${String(mins).padStart(2, '0')}:${String(secInt).padStart(2, '0')}.${tenth}`;
  }

  function formatFileSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function segmentDuration(seg) {
    return Math.max(0, (Number(seg.end) || 0) - (Number(seg.start) || 0));
  }

  function clipDuration(item) {
    return (item.segments || []).reduce((acc, seg) => acc + segmentDuration(seg), 0);
  }

  function formatSegmentsLabel(segments) {
    if (!segments || !segments.length) return '00:00.0 – 00:00.0';
    if (segments.length === 1) {
      return `${formatTime(segments[0].start)} – ${formatTime(segments[0].end)}`;
    }
    const tot = segments.reduce((acc, s) => acc + segmentDuration(s), 0);
    return `${segments.length} cuts · ${tot.toFixed(1)}s`;
  }

  function targetResolutionLabel(aspectRatio, isReel = false, force4k = false) {
    if (isReel) return aspectRatio === '16:9' ? '1920×1080' : '1080×1920';
    if (force4k) return aspectRatio === '16:9' ? '3840×2160' : '2160×3840';
    const w = state.source?.width || 0;
    const h = state.source?.height || 0;
    const maxD = Math.max(w, h);
    const minD = Math.min(w, h);
    if (maxD >= 3840 || minD >= 2160) return aspectRatio === '16:9' ? '3840×2160' : '2160×3840';
    if (maxD >= 2560 || minD >= 1440) return aspectRatio === '16:9' ? '2560×1440' : '1440×2560';
    return aspectRatio === '16:9' ? '1920×1080' : '1080×1920';
  }

  function createProgressId() {
    const arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function makeDefaultShort(id) {
    const dur = Math.min(30, Math.max(1, Number((state.source?.duration || 30).toFixed(1))));
    return {
      kind: 'short',
      id,
      aspectRatio: '9:16',
      aiContentEnabled: true,
      subtitlesEnabled: false,
      subtitlesLoading: false,
      subtitleLanguage: '',
      subtitleCues: [],
      subtitleError: '',
      logoId: state.defaultLogoId || 'none',
      segments: [{ start: 0, end: dur }],
      generated: false,
      aiLoading: false,
      title: '',
      description: '',
      tags: '',
      publishAt: '',
      renderedId: null,
      state: 'idle',
      youtubeState: 'idle',
      youtubeUrl: '',
      youtubeError: '',
      progressPercent: 0,
      progressStage: 'Waiting',
      _previewSegmentIndex: 0,
      _currentTime: 0,
    };
  }

  function makeDefaultReel(id) {
    const dur = Math.min(30, Math.max(3, Number((state.source?.duration || 30).toFixed(1))));
    return {
      kind: 'reel',
      id,
      aspectRatio: '9:16',
      aiContentEnabled: true,
      subtitlesEnabled: false,
      subtitlesLoading: false,
      subtitleLanguage: '',
      subtitleCues: [],
      subtitleError: '',
      logoId: state.defaultLogoId || 'none',
      segments: [{ start: 0, end: dur }],
      generated: false,
      aiLoading: false,
      caption: '',
      shareToFeed: true,
      renderedId: null,
      state: 'idle',
      permalink: '',
      permalinkWarning: false,
      cleanupWarning: false,
      error: '',
      progressPercent: 0,
      progressStage: 'Waiting',
      _previewSegmentIndex: 0,
      _currentTime: 0,
    };
  }

  function makeDefaultQuickClip(id) {
    const dur = Math.min(30, Math.max(1, Number((state.source?.duration || 30).toFixed(1))));
    return {
      kind: 'quick',
      id,
      logoId: state.defaultLogoId || 'none',
      segments: [{ start: 0, end: dur }],
      state: 'idle',
      fileName: '',
      fileSize: 0,
      error: '',
      progressPercent: 0,
      progressStage: 'Waiting',
      _previewSegmentIndex: 0,
      _currentTime: 0,
    };
  }

  function shortRangeError(clip) {
    if (!state.source) return '';
    for (let i = 0; i < clip.segments.length; i += 1) {
      const s = clip.segments[i];
      if (s.start < 0) return `Cut ${i + 1} start time cannot be negative.`;
      if (s.end <= s.start) return `Cut ${i + 1} end time must be after start time.`;
      if (s.end > state.source.duration) return `Cut ${i + 1} exceeds source video duration.`;
    }
    const tot = clipDuration(clip);
    const maxSec = clip.aspectRatio === '16:9' ? MAX_VIDEO_SECONDS : MAX_SHORT_SECONDS;
    if (tot <= 0 || tot > maxSec) {
      return clip.aspectRatio === '16:9'
        ? 'Total duration must be 12 hours or less.'
        : 'Shorts duration must be 3 minutes (180s) or less.';
    }
    return '';
  }

  function reelRangeError(reel) {
    if (!state.source) return '';
    for (let i = 0; i < reel.segments.length; i += 1) {
      const s = reel.segments[i];
      if (s.start < 0) return `Cut ${i + 1} start time cannot be negative.`;
      if (s.end <= s.start) return `Cut ${i + 1} end time must be after start time.`;
      if (s.end > state.source.duration) return `Cut ${i + 1} exceeds source video duration.`;
    }
    const tot = clipDuration(reel);
    if (tot < MIN_INSTAGRAM_REEL_SECONDS || tot > MAX_INSTAGRAM_REEL_SECONDS) {
      return 'Instagram Reels must be between 3 seconds and 15 minutes.';
    }
    return '';
  }

  function quickClipRangeError(clip) {
    if (!state.source) return '';
    for (let i = 0; i < clip.segments.length; i += 1) {
      const s = clip.segments[i];
      if (s.start < 0) return `Cut ${i + 1} start time cannot be negative.`;
      if (s.end <= s.start) return `Cut ${i + 1} end time must be after start time.`;
      if (s.end > state.source.duration) return `Cut ${i + 1} exceeds source video duration.`;
    }
    const tot = clipDuration(clip);
    if (tot <= 0 || tot > MAX_VIDEO_SECONDS) {
      return 'Clip duration must be positive and up to 12 hours.';
    }
    return '';
  }

  function selectedLogo(clip) {
    if (!clip.logoId || clip.logoId === 'none') return null;
    return state.availableLogos.find((l) => l.id === clip.logoId) || null;
  }

  function bindClipVideoPreview(videoEl, clip, getItemCues) {
    videoEl.addEventListener('loadedmetadata', () => {
      const seg0 = clip.segments[0];
      if (seg0) videoEl.currentTime = seg0.start;
    });
    videoEl.addEventListener('play', () => {
      const idx = clip._previewSegmentIndex || 0;
      const seg = clip.segments[idx] || clip.segments[0];
      if (seg && (videoEl.currentTime < seg.start - 0.1 || videoEl.currentTime >= seg.end - 0.05)) {
        clip._previewSegmentIndex = 0;
        videoEl.currentTime = clip.segments[0]?.start || 0;
      }
    });
    videoEl.addEventListener('timeupdate', () => {
      const segIdx = clip._previewSegmentIndex || 0;
      const seg = clip.segments[segIdx];
      if (seg && videoEl.currentTime >= seg.end) {
        const nextIdx = segIdx + 1;
        if (nextIdx < clip.segments.length) {
          clip._previewSegmentIndex = nextIdx;
          videoEl.currentTime = clip.segments[nextIdx].start;
        } else {
          clip._previewSegmentIndex = 0;
          videoEl.currentTime = clip.segments[0].start;
        }
      }
      if (getItemCues) {
        let elapsedBefore = 0;
        for (let i = 0; i < (clip._previewSegmentIndex || 0); i += 1) {
          elapsedBefore += segmentDuration(clip.segments[i]);
        }
        const curSeg = clip.segments[clip._previewSegmentIndex || 0];
        const rel = curSeg ? elapsedBefore + Math.max(0, videoEl.currentTime - curSeg.start) : 0;
        clip._currentTime = rel;
        getItemCues(rel);
      }
    });
  }

  function buildLogoSelector(clip, onSelectLogo) {
    const bar = elCreate('div', 'logo-selector-bar');
    const head = elCreate('div', 'logo-selector-header');
    const copy = elCreate('div', 'subtitle-toggle-copy');
    copy.appendChild(elCreate('span', 'aspect-selector-label', 'TOP-LEFT LOGO (logo/ FOLDER)'));
    const chosen = selectedLogo(clip);
    const subCopy = elCreate(
      'small',
      '',
      clip.logoId === 'none' || !chosen ? 'No logo overlay' : `Attached: ${chosen.name} (auto-sized)`
    );
    copy.appendChild(subCopy);

    const actions = elCreate('div', 'logo-header-actions');
    const btnRefresh = elCreate('button', 'button button-quiet logo-refresh-btn', '↻ Refresh');
    btnRefresh.type = 'button';
    btnRefresh.addEventListener('click', () => refreshLogos(true));

    const btnUpload = elCreate('button', 'button button-outline logo-upload-btn', '+ Upload Logo');
    btnUpload.type = 'button';
    btnUpload.disabled = state.logoUploading;
    btnUpload.addEventListener('click', () => handleLogoBrowseUpload(clip));

    actions.append(btnRefresh, btnUpload);
    head.append(copy, actions);
    bar.appendChild(head);

    const row = elCreate('div', 'logo-options-row');
    const noneBtn = elCreate('button', `logo-option-pill${clip.logoId === 'none' ? ' selected' : ''}`);
    noneBtn.type = 'button';
    noneBtn.append(elCreate('span', 'logo-none-icon', '∅'), elCreate('span', '', 'No Logo'));
    noneBtn.addEventListener('click', () => onSelectLogo('none'));
    row.appendChild(noneBtn);

    for (const logo of state.availableLogos) {
      const wrap = elCreate('div', 'logo-option-wrap');
      const btn = elCreate('button', `logo-option-pill${clip.logoId === logo.id ? ' selected' : ''}`);
      btn.type = 'button';
      const thumb = document.createElement('img');
      thumb.className = 'logo-thumb';
      thumb.src = logo.url;
      thumb.alt = logo.name;
      const label = elCreate('span', 'logo-option-name', `${logo.name}${logo.isHdr10 ? ' · HDR10' : ''}`);
      btn.append(thumb, label);
      btn.addEventListener('click', () => onSelectLogo(logo.id));
      wrap.appendChild(btn);

      if (!logo.isBuiltin) {
        const del = elCreate('button', 'logo-delete-btn', '✕');
        del.type = 'button';
        del.title = 'Remove uploaded logo';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          handleDeleteCustomLogo(logo);
        });
        wrap.appendChild(del);
      }
      row.appendChild(wrap);
    }

    bar.appendChild(row);
    return bar;
  }

  function renderTimingCard(clip, { isQuick = false, isReel = false }) {
    const card = elCreate('article', 'clip-card');
    const header = elCreate('div', 'clip-card-header');
    const titleWrap = elCreate('div', 'clip-card-title-wrap');

    const labelText = isQuick
      ? `CLIP ${String(clip.id).padStart(2, '0')}`
      : isReel
        ? `${clip.aspectRatio === '16:9' ? 'VIDEO' : 'REEL'} ${String(clip.id).padStart(2, '0')}`
        : `${clip.aspectRatio === '16:9' ? 'VIDEO' : 'SHORT'} ${String(clip.id).padStart(2, '0')}`;

    titleWrap.appendChild(elCreate('span', 'section-kicker', labelText));

    const aspectLabel = isQuick ? `9:16 · ${targetResolutionLabel('9:16', false, true)}` : clip.aspectRatio;
    const aspectChip = elCreate(
      'span',
      `aspect-ratio-chip${!isQuick && clip.aspectRatio === '16:9' ? ' is-landscape' : ''}`,
      aspectLabel
    );
    titleWrap.appendChild(aspectChip);

    if (!isQuick && clip.subtitlesEnabled) {
      titleWrap.appendChild(
        elCreate('span', 'subtitle-status-chip', `CC${clip.subtitleLanguage ? ` · ${clip.subtitleLanguage}` : ''}`)
      );
    }

    const timingBadge = elCreate('span', 'clip-timing-badge pending-badge', formatSegmentsLabel(clip.segments));
    titleWrap.appendChild(timingBadge);

    const btnDel = elCreate('button', 'button button-quiet', 'Delete');
    btnDel.type = 'button';
    btnDel.addEventListener('click', () => {
      if (isQuick) state.quickClips = state.quickClips.filter((c) => c.id !== clip.id);
      else if (isReel) state.reels = state.reels.filter((r) => r.id !== clip.id);
      else state.clips = state.clips.filter((c) => c.id !== clip.id);
      renderCurrentView();
    });

    header.append(titleWrap, btnDel);
    card.appendChild(header);

    const body = elCreate('div', 'timing-card-body');
    const vFrame = elCreate('div', 'timing-video-frame');
    const videoEl = document.createElement('video');
    videoEl.src = state.source.previewUrl;
    videoEl.controls = true;
    videoEl.playsInline = true;
    videoEl.preload = 'metadata';
    bindClipVideoPreview(videoEl, clip, null);
    vFrame.appendChild(videoEl);

    const logoObj = selectedLogo(clip);
    if (logoObj) {
      const overlayImg = document.createElement('img');
      overlayImg.className = `live-logo-overlay${!isQuick && clip.aspectRatio === '16:9' ? ' is-landscape' : ''}`;
      overlayImg.src = logoObj.url;
      overlayImg.alt = '';
      vFrame.appendChild(overlayImg);
    }
    body.appendChild(vFrame);

    if (!isQuick) {
      // Aspect Ratio bar
      const aspectBar = elCreate('div', 'aspect-ratio-selector-bar');
      aspectBar.appendChild(elCreate('span', 'aspect-selector-label', 'OUTPUT FORMAT'));
      const pills = elCreate('div', 'aspect-ratio-pills');
      for (const ratio of ['9:16', '16:9']) {
        const pill = elCreate('button', `aspect-pill${clip.aspectRatio === ratio ? ' selected' : ''}`);
        pill.type = 'button';
        const icon = elCreate('span', `aspect-icon ${ratio === '9:16' ? 'aspect-icon-portrait' : 'aspect-icon-landscape'}`);
        const copy = elCreate('span', 'aspect-pill-copy');
        copy.appendChild(elCreate('strong', '', ratio));
        copy.appendChild(
          elCreate(
            'small',
            '',
            `${ratio === '9:16' ? (isReel ? 'Reels (Vertical)' : 'Shorts (Vertical)') : 'Video (Landscape)'} · ${targetResolutionLabel(ratio, isReel, false)}`
          )
        );
        pill.append(icon, copy);
        pill.addEventListener('click', () => {
          clip.aspectRatio = ratio;
          clip.renderedId = null;
          renderCurrentView();
        });
        pills.appendChild(pill);
      }
      aspectBar.appendChild(pills);
      body.appendChild(aspectBar);

      // AI Content Toggle
      const aiBar = elCreate('div', 'subtitle-toggle-bar');
      const aiCopy = elCreate('div', 'subtitle-toggle-copy');
      aiCopy.appendChild(elCreate('span', 'aspect-selector-label', 'AI CONTENT'));
      aiCopy.appendChild(
        elCreate(
          'small',
          '',
          clip.aiContentEnabled
            ? isReel ? 'Generates Caption & Hashtags with AI' : 'Generates Title, Description & Tags with AI'
            : 'Leaves metadata fields empty for manual entry'
        )
      );
      const aiPills = elCreate('div', 'subtitle-switch-pills');
      const aiOff = elCreate('button', `sub-pill${!clip.aiContentEnabled ? ' selected' : ''}`, 'OFF');
      const aiOn = elCreate('button', `sub-pill sub-pill-on${clip.aiContentEnabled ? ' selected' : ''}`, 'ON · AI');
      aiOff.type = 'button';
      aiOn.type = 'button';
      aiOff.addEventListener('click', () => { clip.aiContentEnabled = false; renderCurrentView(); });
      aiOn.addEventListener('click', () => { clip.aiContentEnabled = true; renderCurrentView(); });
      aiPills.append(aiOff, aiOn);
      aiBar.append(aiCopy, aiPills);
      body.appendChild(aiBar);

      // Auto Subtitles Toggle
      const subBar = elCreate('div', 'subtitle-toggle-bar');
      const subCopy = elCreate('div', 'subtitle-toggle-copy');
      subCopy.appendChild(elCreate('span', 'aspect-selector-label', 'AUTO SUBTITLES'));
      subCopy.appendChild(elCreate('small', '', 'Detects audio language & burns frame-synced captions'));
      const subPills = elCreate('div', 'subtitle-switch-pills');
      const subOff = elCreate('button', `sub-pill${!clip.subtitlesEnabled ? ' selected' : ''}`, 'OFF');
      const subOn = elCreate('button', `sub-pill sub-pill-on${clip.subtitlesEnabled ? ' selected' : ''}`, 'ON · Auto CC');
      subOff.type = 'button';
      subOn.type = 'button';
      subOff.addEventListener('click', () => { clip.subtitlesEnabled = false; renderCurrentView(); });
      subOn.addEventListener('click', () => { clip.subtitlesEnabled = true; renderCurrentView(); });
      subPills.append(subOff, subOn);
      subBar.append(subCopy, subPills);
      body.appendChild(subBar);
    }

    // Logo Selector
    body.appendChild(
      buildLogoSelector(clip, (newLogoId) => {
        clip.logoId = newLogoId;
        clip.renderedId = null;
        renderCurrentView();
      })
    );

    // Cuts Container (updated smoothly in-place on slider/number input without destroying <video> or <input>)
    const cutsContainer = elCreate('div', 'timing-cuts-container');
    const errorEl = elCreate('p', 'field-error');
    const cutsTotalEl = elCreate('span', 'cuts-total-badge');
    const cutRangeBadges = [];

    const syncTimingUiInPlace = () => {
      timingBadge.textContent = formatSegmentsLabel(clip.segments);
      cutsTotalEl.textContent = `Total: ${clipDuration(clip).toFixed(1)}s (${clip.segments.length} ${clip.segments.length === 1 ? 'cut' : 'cuts'})`;
      clip.segments.forEach((s, idx) => {
        if (cutRangeBadges[idx]) {
          cutRangeBadges[idx].textContent = `${formatTime(s.start)} – ${formatTime(s.end)} (${segmentDuration(s).toFixed(1)}s)`;
        }
      });
      const errMsg = isQuick ? quickClipRangeError(clip) : isReel ? reelRangeError(clip) : shortRangeError(clip);
      errorEl.textContent = errMsg;
      errorEl.hidden = !errMsg;
      if (isQuick) updateQuickStep2Footer();
      else updateStudioStep2Footer();
    };

    clip.segments.forEach((seg, segIndex) => {
      const segCard = elCreate('div', 'cut-segment-card');
      const segHead = elCreate('div', 'cut-segment-header');
      const tag = elCreate('span', 'cut-tag');
      tag.appendChild(elCreate('span', 'cut-number', `CUT ${segIndex + 1}`));
      const rangeSpan = elCreate('span', 'cut-range', `${formatTime(seg.start)} – ${formatTime(seg.end)} (${segmentDuration(seg).toFixed(1)}s)`);
      cutRangeBadges.push(rangeSpan);
      tag.appendChild(rangeSpan);
      segHead.appendChild(tag);

      if (clip.segments.length > 1) {
        const rmBtn = elCreate('button', 'button button-quiet', '✕ Remove');
        rmBtn.type = 'button';
        rmBtn.addEventListener('click', () => {
          clip.segments.splice(segIndex, 1);
          clip.renderedId = null;
          renderCurrentView();
        });
        segHead.appendChild(rmBtn);
      }
      segCard.appendChild(segHead);

      const slidersBlock = elCreate('div', 'timing-sliders-block');

      const startSliderRow = elCreate('label', 'slider-row');
      const startInfo = elCreate('div', 'slider-info');
      const startValStrong = elCreate('strong', '', formatTime(seg.start));
      startInfo.append(elCreate('span', '', 'start time'), startValStrong);
      const startSlider = document.createElement('input');
      startSlider.type = 'range';
      startSlider.min = '0';
      startSlider.max = String(state.source.duration);
      startSlider.step = '0.1';
      startSlider.value = String(seg.start);

      const endSliderRow = elCreate('label', 'slider-row');
      const endInfo = elCreate('div', 'slider-info');
      const endValStrong = elCreate('strong', '', formatTime(seg.end));
      endInfo.append(elCreate('span', '', 'end time'), endValStrong);
      const endSlider = document.createElement('input');
      endSlider.type = 'range';
      endSlider.min = '0';
      endSlider.max = String(state.source.duration);
      endSlider.step = '0.1';
      endSlider.value = String(seg.end);

      startSliderRow.append(startInfo, startSlider);
      endSliderRow.append(endInfo, endSlider);
      slidersBlock.append(startSliderRow, endSliderRow);
      segCard.appendChild(slidersBlock);

      const inputsGroup = elCreate('div', 'timing-inputs-group');

      const startNumField = elCreate('label', 'time-input-field');
      startNumField.appendChild(elCreate('span', '', 'start time'));
      const startWrap = elCreate('span', 'time-input-wrap');
      const startNum = document.createElement('input');
      startNum.type = 'number';
      startNum.min = '0';
      startNum.max = String(state.source.duration);
      startNum.step = '0.1';
      startNum.value = String(seg.start);
      startWrap.append(startNum, elCreate('span', '', 'sec'));
      startNumField.appendChild(startWrap);

      const endNumField = elCreate('label', 'time-input-field');
      endNumField.appendChild(elCreate('span', '', 'end time'));
      const endWrap = elCreate('span', 'time-input-wrap');
      const endNum = document.createElement('input');
      endNum.type = 'number';
      endNum.min = '0';
      endNum.max = String(state.source.duration);
      endNum.step = '0.1';
      endNum.value = String(seg.end);
      endWrap.append(endNum, elCreate('span', '', 'sec'));
      endNumField.appendChild(endWrap);

      inputsGroup.append(startNumField, endNumField);
      segCard.appendChild(inputsGroup);

      // Independent boundary updates — editing end NEVER mutates start!
      const applyStart = (val) => {
        const clamped = Math.max(0, Math.min(state.source.duration, Number(val) || 0));
        seg.start = Number(clamped.toFixed(1));
        clip.renderedId = null;
        startSlider.value = String(seg.start);
        startNum.value = String(seg.start);
        startValStrong.textContent = formatTime(seg.start);
        clip._previewSegmentIndex = segIndex;
        videoEl.currentTime = seg.start;
        syncTimingUiInPlace();
      };

      const applyEnd = (val) => {
        const clamped = Math.max(0, Math.min(state.source.duration, Number(val) || 0));
        seg.end = Number(clamped.toFixed(1));
        clip.renderedId = null;
        endSlider.value = String(seg.end);
        endNum.value = String(seg.end);
        endValStrong.textContent = formatTime(seg.end);
        clip._previewSegmentIndex = segIndex;
        videoEl.currentTime = seg.end;
        syncTimingUiInPlace();
      };

      startSlider.addEventListener('input', (e) => applyStart(e.target.value));
      startNum.addEventListener('input', (e) => applyStart(e.target.value));
      endSlider.addEventListener('input', (e) => applyEnd(e.target.value));
      endNum.addEventListener('input', (e) => applyEnd(e.target.value));

      cutsContainer.appendChild(segCard);
    });

    const cutsFooter = elCreate('div', 'cuts-footer-row');
    const addCutBtn = elCreate(
      'button',
      'button button-outline',
      `+ Add another cut to ${isQuick ? 'Clip' : isReel ? 'Reel' : 'Short'} ${clip.id}`
    );
    addCutBtn.type = 'button';
    addCutBtn.addEventListener('click', () => {
      const last = clip.segments[clip.segments.length - 1];
      const nextStart = Math.min(state.source.duration - 1, Math.round((last ? last.end : 0) * 10) / 10);
      const nextEnd = Math.min(state.source.duration, Number((nextStart + 10).toFixed(1)));
      clip.segments.push({ start: Math.max(0, nextStart), end: Math.max(nextStart + 1, nextEnd) });
      clip.renderedId = null;
      renderCurrentView();
    });
    cutsFooter.append(addCutBtn, cutsTotalEl);
    cutsContainer.appendChild(cutsFooter);
    body.appendChild(cutsContainer);

    if (!isQuick) {
      const actionRow = elCreate('div', 'timing-action-row');
      const genBtn = elCreate(
        'button',
        'button button-primary',
        clip.aiLoading
          ? (clip.aiContentEnabled ? 'Generating with AI…' : 'Generating Subtitles…')
          : (clip.aiContentEnabled ? 'Generate' : clip.subtitlesEnabled ? 'Generate Subtitles' : 'Continue')
      );
      genBtn.type = 'button';
      genBtn.disabled = clip.aiLoading || Boolean(isReel ? reelRangeError(clip) : shortRangeError(clip));
      genBtn.addEventListener('click', () => generateSingleClip(clip));
      actionRow.appendChild(genBtn);
      body.appendChild(actionRow);
    }

    body.appendChild(errorEl);
    syncTimingUiInPlace();
    card.appendChild(body);
    return card;
  }

  function renderGeneratedCard(clip, { isReel = false }) {
    const card = elCreate('article', 'clip-card is-generated');
    const header = elCreate('div', 'clip-card-header');
    const titleWrap = elCreate('div', 'clip-card-title-wrap');

    const labelText = isReel
      ? `${clip.aspectRatio === '16:9' ? 'VIDEO' : 'REEL'} ${String(clip.id).padStart(2, '0')}`
      : `${clip.aspectRatio === '16:9' ? 'VIDEO' : 'SHORT'} ${String(clip.id).padStart(2, '0')}`;

    titleWrap.appendChild(elCreate('span', 'section-kicker', labelText));
    titleWrap.appendChild(
      elCreate('span', `aspect-ratio-chip${clip.aspectRatio === '16:9' ? ' is-landscape' : ''}`, clip.aspectRatio)
    );
    if (clip.subtitlesEnabled) {
      titleWrap.appendChild(
        elCreate('span', 'subtitle-status-chip', `CC${clip.subtitleLanguage ? ` · ${clip.subtitleLanguage}` : ''}`)
      );
    }
    titleWrap.appendChild(elCreate('span', 'clip-timing-badge ready-badge', `✓ ${formatSegmentsLabel(clip.segments)}`));

    const editBtn = elCreate('button', 'edit-timing-btn', '✎ Adjust timing');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => {
      clip.generated = false;
      clip.renderedId = null;
      renderCurrentView();
    });

    const regenBtn = elCreate(
      'button',
      'ai-regen-btn',
      clip.aiLoading ? 'Generating…' : (clip.aiContentEnabled ? '✦ Re-generate AI' : '✦ Generate with AI')
    );
    regenBtn.type = 'button';
    regenBtn.disabled = clip.aiLoading;
    regenBtn.addEventListener('click', () => regenerateWithAi(clip));

    titleWrap.append(editBtn, regenBtn);

    const delBtn = elCreate('button', 'button button-quiet', 'Delete');
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => {
      if (isReel) state.reels = state.reels.filter((r) => r.id !== clip.id);
      else state.clips = state.clips.filter((c) => c.id !== clip.id);
      renderCurrentView();
    });

    header.append(titleWrap, delBtn);
    card.appendChild(header);

    const body = elCreate('div', `generated-card-body${clip.aspectRatio === '16:9' ? ' is-landscape' : ''}`);
    const previewCol = elCreate('div', 'generated-preview-column');
    const previewBox = elCreate('div', `vertical-preview-box${clip.aspectRatio === '16:9' ? ' landscape-preview-box' : ''}`);

    const subOverlay = elCreate('div', 'live-subtitle-overlay');
    subOverlay.hidden = true;
    const subPill = elCreate('span', 'live-subtitle-pill');
    subOverlay.appendChild(subPill);

    const updateLiveSubtitle = (relTime) => {
      if (!clip.subtitlesEnabled || !clip.subtitleCues.length) {
        subOverlay.hidden = true;
        return;
      }
      const cue = clip.subtitleCues.find((c) => relTime >= c.start && relTime <= c.end);
      if (!cue || !cue.text) {
        subOverlay.hidden = true;
        return;
      }
      subOverlay.hidden = false;
      clearChildren(subPill);
      const words = cue.words && cue.words.length ? cue.words : cue.text.split(/\s+/).map((w) => ({ word: w }));
      for (const tok of words) {
        const active = tok.start != null && tok.end != null && relTime >= tok.start && relTime <= tok.end;
        subPill.appendChild(elCreate('span', `live-sub-word${active ? ' is-active' : ''}`, tok.word));
      }
    };

    const videoEl = document.createElement('video');
    videoEl.src = state.source.previewUrl;
    videoEl.controls = true;
    videoEl.playsInline = true;
    videoEl.preload = 'metadata';
    bindClipVideoPreview(videoEl, clip, updateLiveSubtitle);
    previewBox.appendChild(videoEl);

    const logoObj = selectedLogo(clip);
    if (logoObj) {
      const logoImg = document.createElement('img');
      logoImg.className = `live-logo-overlay${clip.aspectRatio === '16:9' ? ' is-landscape' : ''}`;
      logoImg.src = logoObj.url;
      logoImg.alt = '';
      previewBox.appendChild(logoImg);
    }

    previewBox.appendChild(subOverlay);
    previewBox.appendChild(elCreate('span', 'preview-badge', `${clip.aspectRatio} · ${formatSegmentsLabel(clip.segments)}`));
    previewCol.appendChild(previewBox);
    body.appendChild(previewCol);

    const fieldsCol = elCreate('div', 'generated-fields-column');

    if (isReel) {
      const capField = elCreate('div', 'form-field');
      const capCount = elCreate('span', '', `optional · ${clip.caption.length}/2200`);
      const capLabel = elCreate('label', '', 'Caption ');
      capLabel.appendChild(capCount);
      const capArea = document.createElement('textarea');
      capArea.rows = 5;
      capArea.maxLength = 2200;
      capArea.placeholder = 'Add a caption and hashtags';
      capArea.value = clip.caption;
      capArea.addEventListener('input', (e) => {
        clip.caption = e.target.value;
        capCount.textContent = `optional · ${clip.caption.length}/2200`;
        updateStudioStep2Footer();
      });
      capField.append(capLabel, capArea);

      const feedField = elCreate('div', 'form-field');
      feedField.appendChild(elCreate('label', '', 'Share to feed'));
      const selectFeed = document.createElement('select');
      const optYes = new Option('Yes — share to feed', 'true');
      const optNo = new Option('No — Reels tab only', 'false');
      selectFeed.append(optYes, optNo);
      selectFeed.value = String(clip.shareToFeed !== false);
      selectFeed.addEventListener('change', (e) => {
        clip.shareToFeed = e.target.value === 'true';
      });
      feedField.appendChild(selectFeed);

      fieldsCol.append(capField, feedField);
    } else {
      const titleField = elCreate('div', 'form-field');
      const titleCount = elCreate('span', '', `required for YouTube · ${clip.title.length}/100`);
      const titleLabel = elCreate('label', '', 'Title ');
      titleLabel.appendChild(titleCount);
      const titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.maxLength = 100;
      titleInput.placeholder = clip.aspectRatio === '16:9' ? 'Give this Video a clear title' : 'Give this Short a clear title';
      titleInput.value = clip.title;
      titleInput.addEventListener('input', (e) => {
        clip.title = e.target.value;
        titleCount.textContent = `required for YouTube · ${clip.title.length}/100`;
        updateStudioStep2Footer();
      });
      titleField.append(titleLabel, titleInput);

      const descField = elCreate('div', 'form-field');
      const descCount = elCreate('span', '', `optional · ${clip.description.length}/5000`);
      const descLabel = elCreate('label', '', 'Description ');
      descLabel.appendChild(descCount);
      const descArea = document.createElement('textarea');
      descArea.rows = 5;
      descArea.maxLength = 5000;
      descArea.placeholder = 'What should viewers know?';
      descArea.value = clip.description;
      descArea.addEventListener('input', (e) => {
        clip.description = e.target.value;
        descCount.textContent = `optional · ${clip.description.length}/5000`;
      });
      descField.append(descLabel, descArea);

      const formGrid = elCreate('div', 'form-grid');
      const tagsField = elCreate('div', 'form-field');
      const tagsLabel = elCreate('label', '', 'Tags ');
      tagsLabel.appendChild(elCreate('span', '', 'comma separated'));
      const tagsInput = document.createElement('input');
      tagsInput.type = 'text';
      tagsInput.placeholder = 'tutorial, highlights, gtavi';
      tagsInput.value = clip.tags;
      tagsInput.addEventListener('input', (e) => {
        clip.tags = e.target.value;
      });
      tagsField.append(tagsLabel, tagsInput);

      const pubField = elCreate('div', 'form-field');
      const pubLabel = elCreate('label', '', 'Scheduled publish time ');
      pubLabel.appendChild(elCreate('span', '', '(IST)'));
      const pubInput = document.createElement('input');
      pubInput.type = 'datetime-local';
      pubInput.value = clip.publishAt || '';
      const scheduleNote = elCreate('p', 'schedule-note');
      const updateScheduleNote = () => {
        if (clip.publishAt) {
          scheduleNote.className = 'schedule-note schedule-slot-badge';
          scheduleNote.textContent = `📅 Scheduled: ${clip.publishAt.replace('T', ' ')} IST · Private until publish`;
        } else {
          scheduleNote.className = 'schedule-note';
          scheduleNote.textContent = `This ${clip.aspectRatio === '16:9' ? 'Video' : 'Short'} will be uploaded with public visibility.`;
        }
      };
      updateScheduleNote();
      pubInput.addEventListener('change', (e) => {
        clip.publishAt = e.target.value;
        updateScheduleNote();
        updateStudioStep2Footer();
      });
      pubField.append(pubLabel, pubInput);

      formGrid.append(tagsField, pubField);
      fieldsCol.append(titleField, descField, formGrid, scheduleNote);
    }

    // Subtitles review & editor panel
    const subPanel = elCreate('div', 'subtitles-panel');
    const subHead = elCreate('div', 'subtitles-panel-header');
    const subTitle = elCreate('div', 'subtitles-panel-title');
    subTitle.appendChild(elCreate('span', 'section-kicker', 'SUBTITLES'));
    if (clip.subtitlesEnabled && clip.subtitleLanguage) {
      subTitle.appendChild(elCreate('span', 'lang-badge', `Detected: ${clip.subtitleLanguage}`));
    }

    const subActions = elCreate('div', 'subtitles-panel-actions');
    const ccChip = elCreate('button', `sub-toggle-chip${clip.subtitlesEnabled ? ' is-on' : ''}`, clip.subtitlesEnabled ? 'CC: ON' : 'CC: OFF');
    ccChip.type = 'button';
    ccChip.addEventListener('click', () => {
      clip.subtitlesEnabled = !clip.subtitlesEnabled;
      clip.renderedId = null;
      renderCurrentView();
    });
    subActions.appendChild(ccChip);

    if (clip.subtitlesEnabled) {
      const redetect = elCreate('button', 'ai-regen-btn', clip.subtitlesLoading ? 'Detecting…' : '↻ Re-detect Audio');
      redetect.type = 'button';
      redetect.disabled = clip.subtitlesLoading;
      redetect.addEventListener('click', () => detectClipSubtitles(clip, true));
      subActions.appendChild(redetect);
    }

    subHead.append(subTitle, subActions);
    subPanel.appendChild(subHead);

    if (clip.subtitleError) {
      subPanel.appendChild(elCreate('p', 'field-error', clip.subtitleError));
    }
    if (clip.subtitlesEnabled && clip.subtitlesLoading) {
      subPanel.appendChild(elCreate('p', 'subtitles-hint', 'Extracting audio, detecting language, and aligning subtitles…'));
    } else if (clip.subtitlesEnabled && clip.subtitleCues.length) {
      const list = elCreate('div', 'subtitle-cues-list');
      clip.subtitleCues.forEach((cue, idx) => {
        const row = elCreate('div', 'subtitle-cue-row');
        row.appendChild(elCreate('span', 'cue-time', `${Number(cue.start).toFixed(1)}s–${Number(cue.end).toFixed(1)}s`));
        const cueInput = document.createElement('input');
        cueInput.type = 'text';
        cueInput.value = cue.text;
        cueInput.addEventListener('input', (e) => {
          cue.text = e.target.value;
          clip.renderedId = null;
        });
        const delCue = elCreate('button', 'cue-delete-btn', '✕');
        delCue.type = 'button';
        delCue.addEventListener('click', () => {
          clip.subtitleCues.splice(idx, 1);
          clip.renderedId = null;
          renderCurrentView();
        });
        row.append(cueInput, delCue);
        list.appendChild(row);
      });
      subPanel.appendChild(list);
    } else if (clip.subtitlesEnabled) {
      subPanel.appendChild(elCreate('p', 'subtitles-hint', 'Click "Re-detect Audio" to transcribe and sync subtitles.'));
    }

    fieldsCol.appendChild(subPanel);
    body.appendChild(fieldsCol);
    card.appendChild(body);
    return card;
  }

  function updateSidebarAndTopbar() {
    el.navStep1.classList.toggle('active', state.step === 1);
    el.navStep2.classList.toggle('active', state.step === 2);
    el.navStep2.disabled = !state.source || state.busy;
    el.navStep3.hidden = state.step !== 3;
    el.navStep3.classList.toggle('active', state.step === 3);
    el.navStep3Label.textContent = state.quickWebmMode ? 'Extract clips' : 'Publish';

    el.topbarBreadcrumb.textContent = '';
    el.topbarBreadcrumb.append(
      'Studio ',
      elCreate('span', '', '/'),
      state.step === 1 ? ' New project' : state.step === 2 ? ' Set your clips' : state.quickWebmMode ? ' Extracting clips' : ' Publishing'
    );

    if (state.source) {
      el.sourcePill.hidden = false;
      el.sourcePillName.textContent = state.source.name;
    } else {
      el.sourcePill.hidden = true;
    }

    el.ytDot.classList.toggle('connected', state.youtubeConnected);
    el.ytStatusTitle.textContent = state.youtubeConnected ? 'YouTube connected' : 'YouTube not connected';
    el.ytStatusSub.textContent = state.youtubeConnected
      ? state.youtubeHasReadScope ? 'Live channel sync active' : 'Upload access only'
      : 'Connect before publishing';

    el.igDot.classList.toggle('connected', state.instagramAccountConnected);
    el.igStatusTitle.textContent = state.instagramAccountConnected ? 'Instagram connected' : 'Instagram not connected';
    el.igStatusSub.textContent = state.instagramAccountConnected ? 'Account token valid' : 'Check account credentials';

    if (!state.youtubeConnected) {
      el.btnSidebarYoutube.hidden = false;
      el.btnSidebarYoutube.disabled = !state.youtubeConfigured || state.connectingYoutube || state.busy;
      el.btnSidebarYoutube.textContent = state.connectingYoutube
        ? 'Connecting…'
        : state.youtubeConfigured ? 'Connect account' : 'Set up Google OAuth';
    } else if (!state.youtubeHasReadScope) {
      el.btnSidebarYoutube.hidden = false;
      el.btnSidebarYoutube.disabled = state.connectingYoutube || state.busy;
      el.btnSidebarYoutube.textContent = state.connectingYoutube ? 'Connecting…' : '🔄 Sync YouTube channel';
    } else {
      el.btnSidebarYoutube.hidden = true;
    }
  }

  function updateStep1Controls() {
    el.tabYoutube.classList.toggle('selected', state.sourceMode === 'youtube');
    el.tabLocal.classList.toggle('selected', state.sourceMode === 'local');
    el.panelYoutube.hidden = state.sourceMode !== 'youtube';
    el.panelLocal.hidden = state.sourceMode !== 'local';
    el.localFileLabel.textContent = state.localFileName || 'Drop a video here or click to browse Finder';
    el.btnContinueSource.textContent = state.busy ? 'Loading video…' : 'Continue →';
    el.btnContinueSource.disabled = state.busy
      || (state.sourceMode === 'youtube' && (!state.youtubeUrl.trim() || !state.rightsConfirmed))
      || (state.sourceMode === 'local' && !state.localFilePath);
  }

  function updateQuickStep2Footer() {
    el.quickCountLabel.textContent = `${state.quickClips.length} / ${MAX_CLIPS_PER_TYPE} CLIPS`;
    el.quickFooterCount.textContent = `${state.quickClips.length} / ${MAX_CLIPS_PER_TYPE} Clips`;
    el.btnAddQuickClip.disabled = state.quickClips.length >= MAX_CLIPS_PER_TYPE;
    const valid = state.quickClips.length > 0 && state.quickClips.every((c) => !quickClipRangeError(c));
    el.btnExtractQuick.disabled = !valid || state.busy;
  }

  function canPublishNow() {
    if (state.busy || state.isGeneratingAll) return { ok: false, reason: '' };
    const total = state.clips.length + state.reels.length;
    if (total === 0) return { ok: false, reason: 'Add at least one Short or Reel.' };
    if ([...state.clips, ...state.reels].some((item) => !item.generated)) {
      return { ok: false, reason: 'Generate details for every Short & Reel first.' };
    }
    if (state.clips.some((c) => !c.title.trim() || shortRangeError(c))) {
      return { ok: false, reason: 'Enter a valid title and timing range for every Short.' };
    }
    if (state.reels.some((r) => reelRangeError(r))) {
      return { ok: false, reason: 'Check timing ranges for all Instagram Reels.' };
    }
    if (state.clips.length > 0 && !state.youtubeConnected) {
      return { ok: false, reason: 'Connect YouTube to upload Shorts, or use Save locally.' };
    }
    if (state.reels.length > 0 && (!state.instagramAccountConnected || !state.instagramHostingConfigured)) {
      return { ok: false, reason: 'Configure Instagram + Cloudinary, or use Save locally.' };
    }
    return { ok: true, reason: '' };
  }

  function updateStudioStep2Footer() {
    el.shortsCountLabel.textContent = `${state.clips.length} / ${MAX_CLIPS_PER_TYPE} SHORTS`;
    el.shortsFooterCount.textContent = `${state.clips.length} / ${MAX_CLIPS_PER_TYPE} Shorts`;
    el.btnAddShort.disabled = state.clips.length >= MAX_CLIPS_PER_TYPE;

    el.reelsCountLabel.textContent = `${state.reels.length} / ${MAX_CLIPS_PER_TYPE} REELS`;
    el.reelsFooterCount.textContent = `${state.reels.length} / ${MAX_CLIPS_PER_TYPE} Reels`;
    el.btnAddReel.disabled = state.reels.length >= MAX_CLIPS_PER_TYPE;

    const ungenAll = [...state.clips, ...state.reels].filter((i) => !i.generated).length;
    const ungenReels = state.reels.filter((r) => !r.generated).length;

    el.btnGenerateAllTop.hidden = ungenAll === 0;
    el.btnGenerateAllBottom.hidden = ungenAll === 0;
    const genText = state.isGeneratingAll
      ? `Generating ${state.generatingAllProgress} of ${state.generatingAllTotal}…`
      : `✦ Generate all (${ungenAll})`;
    el.btnGenerateAllTop.textContent = genText;
    el.btnGenerateAllBottom.textContent = genText;
    el.btnGenerateAllTop.disabled = state.isGeneratingAll || state.busy;
    el.btnGenerateAllBottom.disabled = state.isGeneratingAll || state.busy;

    el.btnGenerateReelsSubset.hidden = ungenReels <= 1;
    el.btnGenerateReelsSubset.textContent = `✦ Generate all reels (${ungenReels})`;
    el.btnGenerateReelsSubset.disabled = state.isGeneratingAll || state.busy;

    el.syncBanner.hidden = !(state.youtubeConnected && !state.youtubeHasReadScope);

    if (state.reels.length > 0 && (!state.instagramAccountConnected || !state.instagramHostingConfigured)) {
      el.instagramCallout.hidden = false;
      el.instagramCallout.textContent = state.instagramError || 'Configure Instagram & Cloudinary credentials in key/key.json to publish Reels.';
    } else {
      el.instagramCallout.hidden = true;
    }

    el.btnConnectYoutubeStep2.hidden = !(state.clips.length > 0 && !state.youtubeConnected);
    el.btnConnectYoutubeStep2.disabled = !state.youtubeConfigured || state.connectingYoutube || state.busy;
    el.btnConnectYoutubeStep2.textContent = state.connectingYoutube
      ? 'Connecting…'
      : state.youtubeConfigured ? 'Connect YouTube' : 'Set up Google OAuth';

    if (state.clips.length > 0 && !state.youtubeConfigured) {
      el.youtubeSetupCallout.hidden = false;
      el.youtubeSetupCallout.textContent = 'One-time setup needed: Add your Google OAuth client secrets to key/key.json.';
    } else {
      el.youtubeSetupCallout.hidden = true;
    }

    const total = state.clips.length + state.reels.length;
    const allGen = total > 0 && ungenAll === 0;
    const timingValid = state.clips.every((c) => !shortRangeError(c)) && state.reels.every((r) => !reelRangeError(r));
    el.btnSaveLocalStep2.disabled = !allGen || !timingValid || state.isSavingLocally || state.busy || state.isGeneratingAll;
    el.btnSaveLocalStep2.textContent = state.isSavingLocally
      ? `Saving locally (${state.localSaveProgress}/${state.localSaveTotal})…`
      : '💾 Save locally (no upload)';

    const pub = canPublishNow();
    el.btnPublishMain.disabled = !pub.ok;
    el.btnPublishMain.textContent = state.clips.length && state.reels.length
      ? 'Publish Shorts & Reels →'
      : state.reels.length
        ? 'Publish Instagram Reels →'
        : 'Upload YouTube Shorts →';
    el.publishDisabledHint.hidden = pub.ok || !pub.reason;
    el.publishDisabledHint.textContent = pub.reason;
  }

  function renderStep3Quick() {
    el.quickOutputFolderPath.textContent = state.paths?.clipsFolder || '~/Desktop/data/clips';
    const doneCount = state.quickClips.filter((c) => c.state === 'extracted').length;
    const total = state.quickClips.length;
    const sumPct = state.quickClips.reduce((acc, c) => acc + (c.progressPercent || 0), 0);
    const overallPct = total ? Math.round(sumPct / total) : 0;

    el.quickStep3Title.innerHTML = '';
    el.quickStep3Title.append(
      doneCount === total && total > 0 ? 'Your 9:16 4K WebM clips are' : 'Extracting your',
      document.createElement('br'),
      elCreate('span', 'accent-text', doneCount === total && total > 0 ? 'ready.' : '9:16 4K WebM clips.')
    );
    el.quickOverallLabel.textContent = `${overallPct}% · ${doneCount} / ${total} extracted`;
    el.quickOverallBar.style.width = `${overallPct}%`;

    clearChildren(el.quickPublishList);
    for (const clip of state.quickClips) {
      const row = elCreate('div', 'publish-item');
      row.appendChild(elCreate('div', 'publish-index', String(clip.id).padStart(2, '0')));
      const copy = elCreate('div', 'publish-item-copy');
      copy.appendChild(elCreate('strong', '', `Clip ${clip.id}${clip.fileName ? ` · ${clip.fileName}` : ''}`));
      const meta = [`9:16 · 2160×3840`, formatSegmentsLabel(clip.segments)];
      if (clip.fileSize) meta.push(formatFileSize(clip.fileSize));
      copy.appendChild(elCreate('span', '', meta.join(' · ')));
      if (clip.error) copy.appendChild(elCreate('p', 'upload-error', clip.error));
      row.appendChild(copy);

      const stBadge = elCreate(
        'span',
        `publish-state ${clip.state === 'extracted' ? 'state-done' : clip.state === 'extracting' ? 'state-active' : (clip.state === 'failed' || clip.state === 'canceled') ? 'state-failed' : ''}`,
        clip.state === 'extracting' ? 'Extracting…' : clip.state === 'extracted' ? 'Extracted' : clip.state === 'failed' ? 'Failed' : clip.state === 'canceled' ? 'Canceled' : 'Waiting'
      );
      row.appendChild(stBadge);

      const prog = elCreate('div', 'item-progress');
      const pLabel = elCreate('div', 'item-progress-label');
      pLabel.append(elCreate('span', '', clip.progressStage || 'Waiting'), elCreate('strong', '', `${clip.progressPercent || 0}%`));
      const track = elCreate('div', 'progress-track');
      const fill = document.createElement('span');
      fill.style.width = `${clip.progressPercent || 0}%`;
      track.appendChild(fill);
      prog.append(pLabel, track);
      row.appendChild(prog);

      el.quickPublishList.appendChild(row);
    }

    el.btnQuickCancel.hidden = !state.busy;
    el.btnQuickOpenFolder.hidden = state.busy;
    el.btnQuickBack2.hidden = state.busy;
    const hasFailed = state.quickClips.some((c) => c.state === 'failed' || c.state === 'canceled');
    el.btnQuickRetry.hidden = state.busy || !hasFailed;
    el.btnQuickDone.hidden = state.busy || hasFailed;
  }

  function renderStep3Publish() {
    const items = [...state.clips, ...state.reels];
    const doneCount = state.clips.filter((c) => c.youtubeState === 'uploaded').length
      + state.reels.filter((r) => r.state === 'uploaded').length;
    const total = items.length;
    const sumPct = items.reduce((acc, i) => acc + (i.progressPercent || 0), 0);
    const overallPct = total ? Math.round(sumPct / total) : 0;
    const allComplete = total > 0 && doneCount === total;

    el.publishStep3Title.innerHTML = '';
    el.publishStep3Title.append(
      allComplete ? 'Your videos are' : 'Publishing your',
      document.createElement('br'),
      elCreate('span', 'accent-text', allComplete ? 'live.' : state.clips.length && state.reels.length ? 'Shorts & Reels.' : state.reels.length ? 'Instagram Reels.' : 'YouTube Shorts.')
    );
    el.publishOverallLabel.textContent = `${overallPct}% · ${doneCount} / ${total} ready`;
    el.publishOverallBar.style.width = `${overallPct}%`;

    clearChildren(el.publishList);

    for (const clip of state.clips) {
      const row = elCreate('div', 'publish-item');
      row.appendChild(elCreate('div', 'publish-index', String(clip.id).padStart(2, '0')));
      const copy = elCreate('div', 'publish-item-copy');
      copy.appendChild(elCreate('strong', '', clip.title || `Short ${clip.id}`));
      copy.appendChild(elCreate('span', '', `${clip.aspectRatio} · ${formatSegmentsLabel(clip.segments)}`));
      if (clip.youtubeUrl) {
        const link = elCreate('a', 'video-link', 'View on YouTube ↗');
        link.addEventListener('click', (e) => {
          e.preventDefault();
          api.openExternal(clip.youtubeUrl);
        });
        copy.appendChild(link);
      }
      if (clip.youtubeError) copy.appendChild(elCreate('p', 'upload-error', clip.youtubeError));
      row.appendChild(copy);

      const stText = clip.youtubeState === 'uploading' ? 'Uploading…' : clip.youtubeState === 'uploaded' ? 'Uploaded' : clip.youtubeState === 'failed' ? 'Failed' : 'Waiting';
      const stCls = clip.youtubeState === 'uploaded' ? 'state-done' : clip.youtubeState === 'uploading' ? 'state-active' : clip.youtubeState === 'failed' ? 'state-failed' : '';
      row.appendChild(elCreate('span', `publish-state ${stCls}`, stText));

      const prog = elCreate('div', 'item-progress');
      const pLabel = elCreate('div', 'item-progress-label');
      pLabel.append(elCreate('span', '', clip.progressStage || 'Waiting'), elCreate('strong', '', `${clip.progressPercent || 0}%`));
      const track = elCreate('div', 'progress-track');
      const fill = document.createElement('span');
      fill.style.width = `${clip.progressPercent || 0}%`;
      track.appendChild(fill);
      prog.append(pLabel, track);
      row.appendChild(prog);

      el.publishList.appendChild(row);
    }

    for (const reel of state.reels) {
      const row = elCreate('div', 'publish-item');
      row.appendChild(elCreate('div', 'publish-index', `IG${reel.id}`));
      const copy = elCreate('div', 'publish-item-copy');
      copy.appendChild(elCreate('strong', '', reel.caption ? reel.caption.split('\n')[0].slice(0, 60) : `Reel ${reel.id}`));
      copy.appendChild(elCreate('span', '', `${reel.aspectRatio} · ${formatSegmentsLabel(reel.segments)}`));
      if (reel.state === 'uploaded' && reel.permalink) {
        const link = elCreate('a', 'video-link', 'View Reel on Instagram ↗');
        link.addEventListener('click', (e) => {
          e.preventDefault();
          api.openExternal(reel.permalink);
        });
        copy.appendChild(link);
      }
      if (reel.error) copy.appendChild(elCreate('p', 'upload-error', reel.error));
      row.appendChild(copy);

      const stText = reel.state === 'rendering' ? 'Rendering…' : reel.state === 'uploading' ? 'Uploading…' : reel.state === 'uploaded' ? 'Published' : reel.state === 'failed' ? 'Failed' : 'Waiting';
      const stCls = reel.state === 'uploaded' ? 'state-done' : (reel.state === 'rendering' || reel.state === 'uploading') ? 'state-active' : reel.state === 'failed' ? 'state-failed' : '';
      row.appendChild(elCreate('span', `publish-state ${stCls}`, stText));

      const prog = elCreate('div', 'item-progress');
      const pLabel = elCreate('div', 'item-progress-label');
      pLabel.append(elCreate('span', '', reel.progressStage || 'Waiting'), elCreate('strong', '', `${reel.progressPercent || 0}%`));
      const track = elCreate('div', 'progress-track');
      const fill = document.createElement('span');
      fill.style.width = `${reel.progressPercent || 0}%`;
      track.appendChild(fill);
      prog.append(pLabel, track);
      row.appendChild(prog);

      el.publishList.appendChild(row);
    }

    const hasFailed = state.clips.some((c) => c.youtubeState === 'failed') || state.reels.some((r) => r.state === 'failed');
    el.btnPublishCancel.hidden = allComplete || !state.busy;
    el.btnPublishSaveLocal.hidden = state.busy;
    el.btnPublishRetry.hidden = state.busy || !hasFailed;
    el.btnPublishDone.hidden = state.busy || !allComplete;
  }

  function renderCurrentView() {
    updateSidebarAndTopbar();

    el.viewStep1.hidden = state.step !== 1;
    el.viewStep2Quick.hidden = !(state.step === 2 && state.quickWebmMode);
    el.viewStep2Studio.hidden = !(state.step === 2 && !state.quickWebmMode);
    el.viewStep3Quick.hidden = !(state.step === 3 && state.quickWebmMode);
    el.viewStep3Publish.hidden = !(state.step === 3 && !state.quickWebmMode);

    if (state.step === 1) {
      updateStep1Controls();
      return;
    }

    if (state.step === 2 && state.quickWebmMode) {
      clearChildren(el.quickClipsStack);
      if (!state.quickClips.length) {
        el.quickClipsStack.appendChild(elCreate('div', 'empty-container-notice', 'No clips added. Click "Add clip" below to add Clip 1.'));
      } else {
        for (const clip of state.quickClips) {
          el.quickClipsStack.appendChild(renderTimingCard(clip, { isQuick: true, isReel: false }));
        }
      }
      updateQuickStep2Footer();
      return;
    }

    if (state.step === 2 && !state.quickWebmMode) {
      clearChildren(el.shortsStack);
      if (!state.clips.length) {
        el.shortsStack.appendChild(elCreate('div', 'empty-container-notice', 'No YouTube Shorts added. Click the button below to add one.'));
      } else {
        for (const clip of state.clips) {
          el.shortsStack.appendChild(clip.generated ? renderGeneratedCard(clip, { isReel: false }) : renderTimingCard(clip, { isQuick: false, isReel: false }));
        }
      }

      clearChildren(el.reelsStack);
      if (!state.reels.length) {
        el.reelsStack.appendChild(elCreate('div', 'empty-container-notice', 'No Instagram Reels added. Click the button below to add one.'));
      } else {
        for (const reel of state.reels) {
          el.reelsStack.appendChild(reel.generated ? renderGeneratedCard(reel, { isReel: true }) : renderTimingCard(reel, { isQuick: false, isReel: true }));
        }
      }
      updateStudioStep2Footer();
      return;
    }

    if (state.step === 3 && state.quickWebmMode) {
      renderStep3Quick();
      return;
    }

    if (state.step === 3 && !state.quickWebmMode) {
      renderStep3Publish();
    }
  }

  // ---- DATA & SERVICE ACTIONS ----

  async function checkSystemTools() {
    try {
      const tools = await api.checkTools();
      state.tools = tools;
      const missing = [];
      if (!tools.ffmpeg?.available) missing.push('ffmpeg');
      if (!tools.ffprobe?.available) missing.push('ffprobe');
      if (!tools.ytdlp?.available) missing.push('yt-dlp');

      if (missing.length === 0) {
        el.toolsChip.textContent = 'FFmpeg + yt-dlp ready';
        el.toolsChip.className = 'status-chip is-ok';
        el.toolsBanner.hidden = true;
      } else {
        el.toolsChip.textContent = `Missing: ${missing.join(', ')}`;
        el.toolsChip.className = 'status-chip is-warn';
        el.toolsBannerText.textContent = `Install missing tools via Homebrew before processing: brew install ${missing.join(' ')}`;
        el.toolsBanner.hidden = false;
      }
    } catch {
      el.toolsChip.textContent = 'Tool check unavailable';
    }
  }

  async function refreshLogos(notify = false) {
    try {
      const res = await api.listLogos();
      state.availableLogos = res.logos || [];
      state.defaultLogoId = res.defaultLogoId || 'none';
      if (notify) showMessage(`Logo folder refreshed (${state.availableLogos.length} found).`, 'success');
      renderCurrentView();
    } catch (err) {
      if (notify) showMessage(err.message, 'error');
    }
  }

  async function handleLogoBrowseUpload(clip) {
    const filePath = await api.selectLogo();
    if (!filePath) return;
    state.logoUploading = true;
    renderCurrentView();
    try {
      const uploaded = await api.uploadLogo({ filePath });
      state.availableLogos.push(uploaded);
      clip.logoId = uploaded.id;
      clip.renderedId = null;
      showMessage(`Uploaded logo "${uploaded.name}".`, 'success');
    } catch (err) {
      showMessage(err.message, 'error');
    } finally {
      state.logoUploading = false;
      renderCurrentView();
    }
  }

  async function handleDeleteCustomLogo(logo) {
    try {
      await api.deleteLogo(logo.id);
      state.availableLogos = state.availableLogos.filter((l) => l.id !== logo.id);
      for (const item of [...state.clips, ...state.reels, ...state.quickClips]) {
        if (item.logoId === logo.id) item.logoId = state.defaultLogoId || 'none';
      }
      renderCurrentView();
    } catch (err) {
      showMessage(err.message, 'error');
    }
  }

  async function refreshAccountStatuses() {
    try {
      const yt = await api.getYoutubeStatus();
      state.youtubeConfigured = Boolean(yt.configured);
      state.youtubeConnected = Boolean(yt.connected);
      state.youtubeHasReadScope = Boolean(yt.hasReadScope);
    } catch {
      // Non-fatal
    }
    try {
      const ig = await api.getInstagramStatus();
      state.instagramConfigured = Boolean(ig.configured);
      state.instagramAccountConnected = Boolean(ig.accountConnected);
      state.instagramHostingConfigured = Boolean(ig.hostingConfigured);
      state.instagramError = ig.error || '';
    } catch {
      // Non-fatal
    }
    renderCurrentView();
  }

  async function connectYoutube() {
    state.connectingYoutube = true;
    updateSidebarAndTopbar();
    updateStudioStep2Footer();
    showMessage('Complete Google sign-in in the browser window that just opened…', 'info');
    try {
      const result = await api.connectYoutube();
      await refreshAccountStatuses();
      if (result?.status === 'connected') {
        showMessage('YouTube is connected and ready to publish.', 'success');
      } else if (result?.status === 'cancelled') {
        showMessage('YouTube connection was cancelled or timed out.', 'info');
      } else if (result?.error) {
        showMessage(`YouTube connection failed: ${result.error}`, 'error');
      }
    } catch (err) {
      showMessage(err.message || 'Could not start Google OAuth.', 'error');
    } finally {
      state.connectingYoutube = false;
      updateSidebarAndTopbar();
      updateStudioStep2Footer();
    }
  }

  async function loadSourceVideo() {
    showMessage('');
    state.busy = true;
    updateStep1Controls();
    try {
      const src = state.sourceMode === 'local'
        ? await api.loadLocalSource(state.localFilePath)
        : await api.loadYoutubeSource(state.youtubeUrl.trim(), state.rightsConfirmed);

      state.source = src;
      state.nextShortId = 1;
      state.nextReelId = 1;
      state.nextQuickId = 1;

      if (state.quickWebmMode) {
        state.quickClips = [makeDefaultQuickClip(state.nextQuickId++)];
        state.clips = [];
        state.reels = [];
      } else {
        state.clips = [makeDefaultShort(state.nextShortId++)];
        state.reels = [];
        state.quickClips = [];
      }
      state.step = 2;
      renderCurrentView();
    } catch (err) {
      showMessage(err.message || 'Could not load video source.', 'error');
    } finally {
      state.busy = false;
      updateStep1Controls();
      updateSidebarAndTopbar();
    }
  }

  async function assignNextFreeSlot(clip) {
    if (clip.kind !== 'short' || clip.publishAt) return;
    try {
      const alreadyUsed = state.clips
        .filter((c) => c.id !== clip.id && c.publishAt)
        .map((c) => c.publishAt);
      const res = await api.getNextYoutubeSlots({ count: 1, exclude: alreadyUsed });
      if (res?.slots?.length) {
        clip.publishAt = res.slots[0].localInput;
      }
    } catch {
      // Optional schedule helper
    }
  }

  async function detectClipSubtitles(clip, notify = false) {
    if (!state.source) return;
    clip.subtitlesLoading = true;
    clip.subtitleError = '';
    renderCurrentView();
    try {
      const res = await api.generateAiSubtitles({
        sourceId: state.source.id,
        segments: clip.segments,
      });
      clip.subtitleLanguage = res.languageName || res.languageCode || '';
      clip.subtitleCues = res.cues || [];
      if (notify) {
        showMessage(
          res.hasAudio === false
            ? 'No audio track detected in selected range.'
            : `Detected ${clip.subtitleLanguage} captions (${clip.subtitleCues.length} lines).`,
          res.hasAudio === false ? 'info' : 'success'
        );
      }
    } catch (err) {
      clip.subtitleError = err.message || 'Subtitle generation failed.';
    } finally {
      clip.subtitlesLoading = false;
      renderCurrentView();
    }
  }

  async function generateSingleClip(clip) {
    const isReel = clip.kind === 'reel';
    const errMsg = isReel ? reelRangeError(clip) : shortRangeError(clip);
    if (errMsg) {
      showMessage(errMsg, 'error');
      return;
    }

    clip.aiLoading = true;
    clip.renderedId = null;
    renderCurrentView();

    try {
      const tasks = [];
      if (clip.aiContentEnabled) {
        tasks.push(
          api.generateAiMetadata({
            sourceId: state.source.id,
            segments: clip.segments,
            clipType: isReel ? 'reel' : 'short',
            aspectRatio: clip.aspectRatio,
          }).then((meta) => {
            if (isReel) {
              clip.caption = meta.caption || meta.title || '';
            } else {
              clip.title = meta.title || '';
              clip.description = meta.description || '';
              clip.tags = meta.tags || '';
            }
          })
        );
      } else if (isReel) {
        clip.caption = '';
      } else {
        clip.title = '';
        clip.description = '';
        clip.tags = '';
      }

      if (clip.subtitlesEnabled) {
        tasks.push(detectClipSubtitles(clip, false));
      }

      if (!isReel) {
        tasks.push(assignNextFreeSlot(clip));
      }

      await Promise.all(tasks);
      clip.generated = true;
    } catch (err) {
      showMessage(`AI generation failed: ${err.message}. You can enter details manually.`, 'error');
      clip.generated = true;
    } finally {
      clip.aiLoading = false;
      renderCurrentView();
    }
  }

  async function regenerateWithAi(clip) {
    clip.aiContentEnabled = true;
    await generateSingleClip(clip);
  }

  async function generateAll(onlyKind = null) {
    const queue = [];
    if (onlyKind !== 'reels') {
      queue.push(...state.clips.filter((c) => !c.generated));
    }
    queue.push(...state.reels.filter((r) => !r.generated));
    if (!queue.length) return;

    state.isGeneratingAll = true;
    state.generatingAllProgress = 0;
    state.generatingAllTotal = queue.length;
    renderCurrentView();

    try {
      for (let i = 0; i < queue.length; i += 1) {
        state.generatingAllProgress = i + 1;
        updateStudioStep2Footer();
        await generateSingleClip(queue[i]);
      }
    } finally {
      state.isGeneratingAll = false;
      renderCurrentView();
    }
  }

  function convertLocalPublishAtToIso(localInput) {
    if (!localInput || !localInput.trim()) return null;
    const clean = localInput.trim();
    if (/Z$|[+-]\d{2}:\d{2}$/.test(clean)) return clean;
    return `${clean}:00+05:30`;
  }

  async function ensureItemRendered(item, outputType, clipNumber = null) {
    const progressId = createProgressId();
    state.activeProgressMap.set(progressId, item);
    item.progressId = progressId;
    item.progressPercent = 0;
    item.progressStage = outputType === 'quick_clip' ? 'Extracting' : 'Rendering';

    const logoObj = selectedLogo(item);
    try {
      const rendered = await api.renderClip({
        sourceId: state.source.id,
        progressId,
        segments: item.segments,
        resizeMode: 'crop',
        aspectRatio: item.aspectRatio || '9:16',
        outputType,
        clipNumber,
        logoMode: item.logoId === 'none' ? 'none' : 'custom',
        logoId: item.logoId || 'default-logo',
        subtitlesEnabled: Boolean(item.subtitlesEnabled),
        subtitleLanguage: item.subtitleLanguage || '',
        subtitleCues: item.subtitleCues || [],
      });
      item.renderedId = rendered.id;
      return rendered;
    } finally {
      state.activeProgressMap.delete(progressId);
    }
  }

  async function extractQuickClips() {
    if (!state.quickClips.length || state.busy) return;
    state.step = 3;
    state.busy = true;
    showMessage('');

    for (const clip of state.quickClips) {
      if (clip.state !== 'extracted') {
        clip.state = 'waiting';
        clip.error = '';
        clip.progressPercent = 0;
        clip.progressStage = 'Waiting';
      }
    }
    renderCurrentView();

    for (const clip of state.quickClips) {
      if (clip.state === 'extracted') continue;
      if (!state.busy) break;
      clip.state = 'extracting';
      renderStep3Quick();
      try {
        const res = await ensureItemRendered(clip, 'quick_clip', clip.id);
        clip.state = 'extracted';
        clip.fileName = res.fileName;
        clip.fileSize = res.fileSize;
        clip.progressPercent = 100;
        clip.progressStage = 'Extracted';
      } catch (err) {
        clip.state = err.message.toLowerCase().includes('cancel') ? 'canceled' : 'failed';
        clip.error = err.message;
      }
      renderStep3Quick();
    }

    state.busy = false;
    renderCurrentView();
  }

  async function saveLocally() {
    if (state.isSavingLocally || state.busy) return;
    const allItems = [...state.clips, ...state.reels];
    if (!allItems.length) return;

    state.isSavingLocally = true;
    state.busy = true;
    state.localSaveTotal = allItems.length;
    state.localSaveProgress = 0;
    showMessage('');
    renderCurrentView();

    try {
      for (let i = 0; i < state.clips.length; i += 1) {
        const clip = state.clips[i];
        state.localSaveProgress = i + 1;
        updateStudioStep2Footer();
        if (!clip.renderedId) {
          await ensureItemRendered(clip, 'youtube_short');
        }
      }
      for (let i = 0; i < state.reels.length; i += 1) {
        const reel = state.reels[i];
        state.localSaveProgress = state.clips.length + i + 1;
        updateStudioStep2Footer();
        if (!reel.renderedId) {
          await ensureItemRendered(reel, 'instagram_reel');
        }
      }

      const payload = {
        sourceId: state.source.id,
        shorts: state.clips.map((c) => ({
          id: c.id,
          renderedId: c.renderedId,
          title: c.title,
          description: c.description,
          tags: c.tags,
          publishAt: c.publishAt || '',
          aspectRatio: c.aspectRatio,
          logoName: selectedLogo(c)?.name || '',
          subtitlesEnabled: Boolean(c.subtitlesEnabled),
          subtitleLanguage: c.subtitleLanguage || '',
          subtitleCues: c.subtitleCues || [],
          segments: c.segments,
        })),
        reels: state.reels.map((r) => ({
          id: r.id,
          renderedId: r.renderedId,
          caption: r.caption,
          shareToFeed: r.shareToFeed !== false,
          aspectRatio: r.aspectRatio,
          logoName: selectedLogo(r)?.name || '',
          subtitlesEnabled: Boolean(r.subtitlesEnabled),
          subtitleLanguage: r.subtitleLanguage || '',
          subtitleCues: r.subtitleCues || [],
          segments: r.segments,
        })),
      };

      const result = await api.saveLocalExports(payload);
      showLocalSaveModal(result);
    } catch (err) {
      showMessage(`Save locally failed: ${err.message}`, 'error');
    } finally {
      state.isSavingLocally = false;
      state.busy = false;
      renderCurrentView();
    }
  }

  function showLocalSaveModal(result) {
    clearChildren(el.localSaveSummary);

    const buildFolderSection = (title, items, folderType, folderPath) => {
      const card = elCreate('div', 'folder-summary-card');
      const top = elCreate('div', 'folder-card-top');
      top.appendChild(elCreate('span', 'folder-badge', `${title} (${items.length})`));
      const openBtn = elCreate('button', 'button button-outline', '📁 Open in Finder');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => api.openFolder(folderType));
      top.appendChild(openBtn);

      card.appendChild(top);
      card.appendChild(elCreate('code', 'folder-path', folderPath));

      const ul = elCreate('ul', 'saved-files-list');
      for (const item of items) {
        const li = elCreate('li', '');
        li.textContent = `🎬 ${item.videoFileName}${item.alreadyPresent ? ' (already present)' : ''} · 📄 ${item.txtFileName}`;
        ul.appendChild(li);
      }
      card.appendChild(ul);
      return card;
    };

    if (result.savedShorts?.length) {
      el.localSaveSummary.appendChild(buildFolderSection('SHORTS FOLDER', result.savedShorts, 'shorts', result.shortsFolder));
    }
    if (result.savedReels?.length) {
      el.localSaveSummary.appendChild(buildFolderSection('REELS FOLDER', result.savedReels, 'reels', result.reelsFolder));
    }

    el.localSaveDialog.hidden = false;
  }

  async function publishAll(retryOnly = false) {
    if (state.busy) return;
    state.step = 3;
    state.busy = true;
    showMessage('');

    for (const clip of state.clips) {
      if (!retryOnly || clip.youtubeState === 'failed') {
        clip.youtubeState = 'waiting';
        clip.youtubeError = '';
        clip.progressPercent = 0;
        clip.progressStage = 'Waiting';
      }
    }
    for (const reel of state.reels) {
      if (!retryOnly || reel.state === 'failed') {
        reel.state = 'waiting';
        reel.error = '';
        reel.progressPercent = 0;
        reel.progressStage = 'Waiting';
      }
    }
    renderCurrentView();

    for (const clip of state.clips) {
      if (!state.busy) break;
      if (retryOnly && clip.youtubeState === 'uploaded') continue;
      try {
        clip.state = 'rendering';
        renderStep3Publish();
        if (!clip.renderedId) {
          await ensureItemRendered(clip, 'youtube_short');
        }
        clip.youtubeState = 'uploading';
        renderStep3Publish();
        const upProgressId = createProgressId();
        state.activeProgressMap.set(upProgressId, clip);
        clip.progressId = upProgressId;
        const uploaded = await api.uploadToYoutube({
          renderedId: clip.renderedId,
          progressId: upProgressId,
          title: clip.title.trim(),
          description: clip.description.trim(),
          tags: clip.tags.split(',').map((t) => t.trim()).filter(Boolean),
          publishAt: convertLocalPublishAtToIso(clip.publishAt),
          aspectRatio: clip.aspectRatio,
        });
        state.activeProgressMap.delete(upProgressId);
        clip.youtubeState = 'uploaded';
        clip.youtubeUrl = uploaded.url;
        clip.progressPercent = 100;
        clip.progressStage = 'Uploaded';
      } catch (err) {
        clip.youtubeState = 'failed';
        clip.youtubeError = err.message;
      }
      renderStep3Publish();
    }

    for (const reel of state.reels) {
      if (!state.busy) break;
      if (retryOnly && reel.state === 'uploaded') continue;
      try {
        reel.state = 'rendering';
        renderStep3Publish();
        if (!reel.renderedId) {
          await ensureItemRendered(reel, 'instagram_reel');
        }
        reel.state = 'uploading';
        renderStep3Publish();
        const upProgressId = createProgressId();
        state.activeProgressMap.set(upProgressId, reel);
        reel.progressId = upProgressId;
        const uploaded = await api.uploadInstagramReel({
          renderedId: reel.renderedId,
          progressId: upProgressId,
          caption: reel.caption,
          shareToFeed: reel.shareToFeed !== false,
        });
        state.activeProgressMap.delete(upProgressId);
        reel.state = 'uploaded';
        reel.permalink = uploaded.permalink || '';
        reel.permalinkWarning = Boolean(uploaded.permalinkWarning);
        reel.cleanupWarning = Boolean(uploaded.cleanupWarning);
        reel.progressPercent = 100;
        reel.progressStage = 'Published';
      } catch (err) {
        reel.state = 'failed';
        reel.error = err.message;
      }
      renderStep3Publish();
    }

    state.busy = false;
    renderCurrentView();
  }

  async function confirmCancelActiveWork() {
    const ids = Array.from(state.activeProgressMap.keys());
    el.btnCancelDialogYes.disabled = true;
    try {
      if (ids.length) {
        await api.cancelTasks(ids);
      }
      state.busy = false;
      el.cancelDialog.hidden = true;
      state.step = 2;
      renderCurrentView();
    } catch (err) {
      el.cancelDialogError.textContent = err.message || 'Could not cancel tasks cleanly.';
      el.cancelDialogError.hidden = false;
    } finally {
      el.btnCancelDialogYes.disabled = false;
    }
  }

  // ---- WIRE EVENTS ----

  el.navStep1.addEventListener('click', () => {
    if (state.busy) return;
    state.step = 1;
    renderCurrentView();
  });
  el.navStep2.addEventListener('click', () => {
    if (state.busy || !state.source) return;
    state.step = 2;
    renderCurrentView();
  });

  el.btnSidebarYoutube.addEventListener('click', connectYoutube);
  el.btnSyncReconnect.addEventListener('click', connectYoutube);
  el.btnConnectYoutubeStep2.addEventListener('click', connectYoutube);

  el.tabYoutube.addEventListener('click', () => {
    state.sourceMode = 'youtube';
    updateStep1Controls();
  });
  el.tabLocal.addEventListener('click', () => {
    state.sourceMode = 'local';
    updateStep1Controls();
  });
  el.inputYoutubeUrl.addEventListener('input', (e) => {
    state.youtubeUrl = e.target.value;
    updateStep1Controls();
  });
  el.chkRights.addEventListener('change', (e) => {
    state.rightsConfirmed = e.target.checked;
    updateStep1Controls();
  });
  el.chkQuickWebm.addEventListener('change', (e) => {
    state.quickWebmMode = e.target.checked;
    if (state.source) {
      if (state.quickWebmMode && !state.quickClips.length) {
        state.quickClips = [makeDefaultQuickClip(state.nextQuickId++)];
      } else if (!state.quickWebmMode && !state.clips.length) {
        state.clips = [makeDefaultShort(state.nextShortId++)];
      }
    }
  });

  const pickLocalFile = async () => {
    const filePath = await api.selectVideo();
    if (!filePath) return;
    state.sourceMode = 'local';
    state.localFilePath = filePath;
    state.localFileName = filePath.split(/[/\\]/).pop() || filePath;
    updateStep1Controls();
  };

  el.localDropzone.addEventListener('click', pickLocalFile);
  el.localDropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pickLocalFile();
    }
  });
  el.localDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    el.localDropzone.classList.add('is-dragover');
  });
  el.localDropzone.addEventListener('dragleave', () => {
    el.localDropzone.classList.remove('is-dragover');
  });
  el.localDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.localDropzone.classList.remove('is-dragover');
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const droppedPath = api.getDroppedPath(file);
    if (droppedPath) {
      state.sourceMode = 'local';
      state.localFilePath = droppedPath;
      state.localFileName = file.name || droppedPath.split(/[/\\]/).pop();
      updateStep1Controls();
    }
  });

  el.btnContinueSource.addEventListener('click', loadSourceVideo);
  el.btnQuickChangeVideo.addEventListener('click', () => { state.step = 1; renderCurrentView(); });
  el.btnQuickBack1.addEventListener('click', () => { state.step = 1; renderCurrentView(); });
  el.btnStudioChangeVideo.addEventListener('click', () => { state.step = 1; renderCurrentView(); });
  el.btnStudioBack1.addEventListener('click', () => { state.step = 1; renderCurrentView(); });

  el.btnAddQuickClip.addEventListener('click', () => {
    if (state.quickClips.length >= MAX_CLIPS_PER_TYPE) return;
    state.quickClips.push(makeDefaultQuickClip(state.nextQuickId++));
    renderCurrentView();
  });
  el.btnAddShort.addEventListener('click', () => {
    if (state.clips.length >= MAX_CLIPS_PER_TYPE) return;
    state.clips.push(makeDefaultShort(state.nextShortId++));
    renderCurrentView();
  });
  el.btnAddReel.addEventListener('click', () => {
    if (state.reels.length >= MAX_CLIPS_PER_TYPE) return;
    state.reels.push(makeDefaultReel(state.nextReelId++));
    renderCurrentView();
  });

  el.btnExtractQuick.addEventListener('click', extractQuickClips);
  el.btnGenerateAllTop.addEventListener('click', () => generateAll());
  el.btnGenerateAllBottom.addEventListener('click', () => generateAll());
  el.btnGenerateReelsSubset.addEventListener('click', () => generateAll('reels'));
  el.btnSaveLocalStep2.addEventListener('click', saveLocally);
  el.btnPublishMain.addEventListener('click', () => publishAll(false));

  el.btnOpenClipsTop.addEventListener('click', () => api.openFolder('clips'));
  el.btnQuickOpenFolder.addEventListener('click', () => api.openFolder('clips'));
  el.btnQuickBack2.addEventListener('click', () => { state.step = 2; renderCurrentView(); });
  el.btnQuickRetry.addEventListener('click', extractQuickClips);
  el.btnQuickDone.addEventListener('click', () => { state.step = 1; renderCurrentView(); });
  el.btnQuickCancel.addEventListener('click', () => { el.cancelDialog.hidden = false; });

  el.btnPublishCancel.addEventListener('click', () => { el.cancelDialog.hidden = false; });
  el.btnPublishSaveLocal.addEventListener('click', saveLocally);
  el.btnPublishRetry.addEventListener('click', () => publishAll(true));
  el.btnPublishDone.addEventListener('click', () => { state.step = 1; renderCurrentView(); });

  el.btnCancelDialogNo.addEventListener('click', () => { el.cancelDialog.hidden = true; });
  el.btnCancelDialogYes.addEventListener('click', confirmCancelActiveWork);

  el.btnLocalSaveCloseX.addEventListener('click', () => { el.localSaveDialog.hidden = true; });
  el.btnLocalSaveDone.addEventListener('click', () => { el.localSaveDialog.hidden = true; });

  // Live IPC listeners
  api.onTaskProgress((payload) => {
    const item = state.activeProgressMap.get(payload.progressId);
    if (!item) return;
    item.progressPercent = payload.percent;
    item.progressStage = payload.stage;
    if (state.step === 3 && state.quickWebmMode) renderStep3Quick();
    else if (state.step === 3) renderStep3Publish();
  });

  api.onYoutubeOAuthComplete(() => {
    refreshAccountStatuses();
  });

  api.onMenuAction((action) => {
    if (action === 'pick-local-video' && !state.busy) {
      state.step = 1;
      renderCurrentView();
      pickLocalFile();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.busy) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  async function init() {
    state.paths = await api.getPaths().catch(() => null);
    await Promise.all([
      checkSystemTools(),
      refreshLogos(false),
      refreshAccountStatuses(),
    ]);
    renderCurrentView();
  }

  init();
})();
