import { createSessionTimers } from './session.js';
import { createConnectionFeedback } from './feedback.js';
import { type Preferences } from './preferences.js';
import { type QueuePage, type Item, type Part } from './queue.js';
import type ArtplayerInstance from 'artplayer';
import type { ArchiveContext } from '../../../../shared/api/archive-context.js';
import { type PlaybackDeliveryViewStatus } from '../../../../shared/playback-policy.js';
import type { ApiClient } from '../../shared/api.js';
import { requireElement } from '../../shared/dom.js';

export interface PageCursor {hasPrevious: boolean; previousCursor: string | null; hasMore:boolean; nextCursor:string | null}
export interface PlaybackState {
  art: ArtplayerInstance | null; userId: string | null; mediaId: number | null; mode: 'favorite'|'library'|'single';
  page:number;pageSize:number;total:number;focusIndex:number;items:Item[];pages:Map<number,Item[]>;pageCursors:Map<number,PageCursor>;
  queueNodes:Map<string,HTMLButtonElement>;queueObserver:IntersectionObserver|null;queueController:AbortController|null;
  queuePromise:Promise<QueuePage|null>|null;queueToken:number;queueLoading:boolean;queueLoadingDirection:string|null;
  queueError:{page:number;direction:string;message:string}|null;itemIndex:number;partIndex:number;loadingToken:number;
  deliveryMode:string;alistBrowserConfigured:boolean;deliveryAttemptId:string|null;deliveryStatus:PlaybackDeliveryViewStatus;deliveryController:AbortController|null;cachedDirect:boolean;
  metadataReported:Set<string>;metadataReporting:Set<string>;metadataControllers:Map<string,AbortController>;metadataRetryTimers:Map<string,ReturnType<typeof setTimeout>>;
  progressTimer:ReturnType<typeof setInterval>|null;continuous:boolean;preferences:Preferences|null;drawerOpen:boolean;swipeChanging:boolean;
  swipe:{pointerId:number|null;startX:number;startY:number;deltaX:number;deltaY:number;tracking:boolean};
  trigger:HTMLElement|null;focusBvid:string|null;libraryContext:ArchiveContext|null;
  search:{query:string;shownQuery:string;page:number;total:number;hasMore:boolean;items:Item[];nodes:Map<string,HTMLButtonElement>;
    timer:ReturnType<typeof setTimeout>|null;controller:AbortController|null;token:number;loading:boolean;error:{page:number;message:string}|null};
}

export function playbackElements(document: Document) {
  return {
    playbackArt: requireElement(document, '#playbackArt', HTMLDivElement),
    playbackStage: requireElement(document, '#playbackStage', HTMLElement),
    playbackImmersiveQueueBtn: requireElement(document, '#playbackImmersiveQueueBtn', HTMLButtonElement),
    playbackDrawerBackdrop: requireElement(document, '#playbackDrawerBackdrop', HTMLElement),
    playbackQueueList: requireElement(document, '#playbackQueueList', HTMLElement),
    playbackSearchInput: requireElement(document, '#playbackSearchInput', HTMLInputElement),
    playbackMessageTitle: requireElement(document, '#playbackMessageTitle', HTMLElement),
    playbackMessageDetail: requireElement(document, '#playbackMessageDetail', HTMLElement),
    playbackPreviousBtn: requireElement(document, '#playbackPreviousBtn', HTMLButtonElement),
    playbackNextBtn: requireElement(document, '#playbackNextBtn', HTMLButtonElement),
    playbackContinuousBtn: requireElement(document, '#playbackContinuousBtn', HTMLButtonElement),
    playbackPartList: requireElement(document, '#playbackPartList', HTMLElement),
    playbackModal: requireElement(document, '#playbackModal', HTMLElement),
    playbackMobilePortraitBtn: requireElement(document, '#playbackMobilePortraitBtn', HTMLButtonElement),
    closePlaybackImmersiveBtn: requireElement(document, '#closePlaybackImmersiveBtn', HTMLButtonElement),
    playbackSearchControls: requireElement(document, '#playbackSearchControls', HTMLElement),
    playbackSearchStatus: requireElement(document, '#playbackSearchStatus', HTMLElement),
    playbackQueueHeading: requireElement(document, '#playbackQueueHeading', HTMLElement),
    playbackQueueCount: requireElement(document, '#playbackQueueCount', HTMLElement),
    playbackNowMeta: requireElement(document, '#playbackNowMeta', HTMLElement),
    playbackImmersiveAlistLink: requireElement(document, '#playbackImmersiveAlistLink', HTMLAnchorElement),
    playbackImmersiveTitle: requireElement(document, '#playbackImmersiveTitle', HTMLElement),
    playbackImmersiveDetail: requireElement(document, '#playbackImmersiveDetail', HTMLElement),
    playbackDialogTitle: requireElement(document, '#playbackDialogTitle', HTMLElement),
    playbackNowTitle: requireElement(document, '#playbackNowTitle', HTMLElement),
    playbackImmersivePosition: requireElement(document, '#playbackImmersivePosition', HTMLElement),
    closePlaybackBtn: requireElement(document, '#closePlaybackBtn', HTMLButtonElement),
    playbackImmersiveExitBtn: requireElement(document, '#playbackImmersiveExitBtn', HTMLButtonElement),
    playbackQueueCloseBtn: requireElement(document, '#playbackQueueCloseBtn', HTMLButtonElement),
    playbackSearchClearBtn: requireElement(document, '#playbackSearchClearBtn', HTMLButtonElement),
    playbackRetryBtn: requireElement(document, '#playbackRetryBtn', HTMLButtonElement),
    playbackSkipBtn: requireElement(document, '#playbackSkipBtn', HTMLButtonElement),
  };
}

export interface PlaybackActions {
  playbackState: PlaybackState;
  elements: ReturnType<typeof playbackElements>;
  document: Document;
  fetchJson: ApiClient['request'];
  fetchJsonSilent: ApiClient['silent'];
  later: ReturnType<typeof createSessionTimers>['later'];
  frame: ReturnType<typeof createSessionTimers>['frame'];
  safeText(value: unknown, fallback?: string): string;
  setHidden(target: string | HTMLElement | null, hidden: boolean): void;
  localCoverUrl(item: {coverLocalPath?: string} | null): string;
  persistPlaybackPreferences(): void;
  currentPlaybackItem(): Item | null;
  currentPlaybackPart(): Part | null;
  savePlaybackProgress(): void;
  destroyCurrentArt(): void;
  loadArtplayer(): Promise<typeof ArtplayerInstance>;
  prepareNextPlayback(item: Item, part: Part): void;
  playbackCoverUrl(item: Item | null): string;
  stepPlayback(direction: number, fromEnded?: boolean): Promise<void>;
  playCurrentSelection(autoplay: boolean, options?: {forceProxy?: boolean; resumeTime?: number; attemptId?: string; refreshDirect?: boolean}): Promise<void>;
  syncPlaybackQueueSelection(options?: {alignDesktop?: boolean; behavior?: ScrollBehavior; forceQueue?: boolean}): void;
  setupPlaybackQueueObserver(): void;
  updatePlaybackNow(): void;
}

export type PlaybackPorts = PlaybackActions & ReturnType<typeof createConnectionFeedback>;
