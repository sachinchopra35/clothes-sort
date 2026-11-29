import type Phaser from "phaser";
import { MUSIC_TRACKS } from "./musicCatalog";
import { getSettings, setMusicTrackIndex } from "../state/settings";
import { effectiveMusicPlaybackVolume } from "./volumeBalance";
import { getAudioContext } from "./audioContext";

/**
 * Background music streams from a single <audio> element. Tracks must not be decoded up
 * front: the full set decodes to ~800 MB of PCM, which gets the iOS web view killed on
 * 4 GB devices (iPhone 11–13). iOS ignores HTMLMediaElement.volume, so the element is
 * routed through a Web Audio gain node for the volume slider.
 */
let element: HTMLAudioElement | null = null;
let gain: GainNode | null = null;
let currentIndex = -1;
let pausedByUs = false;
let playBlocked = false;
let gestureSeen = false;
let advancing = false;
let resumeOnVisible = false;
const trackChangeListeners = new Set<() => void>();

export function subscribeMusicTrackChange(listener: () => void): () => void {
  trackChangeListeners.add(listener);
  return () => trackChangeListeners.delete(listener);
}

function notifyMusicTrackChange(): void {
  for (const listener of trackChangeListeners) {
    listener();
  }
}

function effectiveMusicVolume(): number {
  return effectiveMusicPlaybackVolume(getSettings().musicVolume);
}

function shouldPlay(): boolean {
  return effectiveMusicVolume() > 0.001;
}

function audioElement(): HTMLAudioElement | null {
  if (element) return element;
  if (typeof Audio === "undefined") return null;

  const el = new Audio();
  el.preload = "auto";
  el.setAttribute("playsinline", "");
  el.addEventListener("ended", onTrackEnded);
  element = el;

  const ctx = getAudioContext();
  if (ctx) {
    try {
      gain = ctx.createGain();
      ctx.createMediaElementSource(el).connect(gain);
      gain.connect(ctx.destination);
    } catch {
      gain = null;
    }
  }
  installLifecycleHooks();
  return el;
}

function applyVolume(): void {
  const vol = effectiveMusicVolume();
  if (gain) {
    gain.gain.value = vol;
  } else if (element) {
    element.volume = vol;
  }
}

function startPlayback(): void {
  const el = element;
  if (!el) return;
  pausedByUs = false;
  void getAudioContext()?.resume().catch(() => undefined);
  el.play().then(
    () => {
      playBlocked = false;
    },
    () => {
      playBlocked = true;
    },
  );
}

function pausePlayback(): void {
  if (!element || element.paused) return;
  pausedByUs = true;
  element.pause();
}

function isPlaying(): boolean {
  return element !== null && !element.paused && !element.ended;
}

function isPaused(): boolean {
  return element !== null && element.paused && pausedByUs;
}

function onTrackEnded(): void {
  if (advancing || !shouldPlay() || MUSIC_TRACKS.length === 0) return;
  advancing = true;
  try {
    const next = (currentIndex + 1) % MUSIC_TRACKS.length;
    playIndex(next, true);
  } finally {
    advancing = false;
  }
}

function onFirstGesture(): void {
  gestureSeen = true;
  void getAudioContext()?.resume().catch(() => undefined);
  if (playBlocked && shouldPlay() && currentIndex >= 0) {
    startPlayback();
  }
}

function onVisibilityChange(): void {
  if (document.hidden) {
    resumeOnVisible = isPlaying();
    pausePlayback();
  } else if (resumeOnVisible && shouldPlay()) {
    resumeOnVisible = false;
    startPlayback();
  }
}

let lifecycleHooksInstalled = false;

function installLifecycleHooks(): void {
  if (lifecycleHooksInstalled || typeof document === "undefined") return;
  lifecycleHooksInstalled = true;
  for (const type of ["touchend", "pointerup", "click", "keydown"]) {
    document.addEventListener(type, onFirstGesture, { capture: true });
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
}

/** Kept for scene wiring; playback no longer depends on a Phaser scene. */
export function registerMusicScene(_scene: Phaser.Scene): void {
  audioElement();
}

export function unlockMusicFromGesture(): void {
  onFirstGesture();
}

/** True until the browser has allowed playback (iOS needs a user gesture first). */
export function isMusicLocked(): boolean {
  return playBlocked || (!gestureSeen && getAudioContext()?.state === "suspended");
}

export function applyMusicSettings(): void {
  applyVolume();
  if (!shouldPlay()) {
    pausePlayback();
    return;
  }
  const settings = getSettings();
  if (currentIndex !== settings.musicTrackIndex) {
    playIndex(settings.musicTrackIndex, false);
    return;
  }
  if (isPaused()) {
    startPlayback();
  }
}

function playIndex(index: number, persistIndex: boolean): void {
  const track = MUSIC_TRACKS[index];
  const el = audioElement();
  if (!track || !el) return;

  pausedByUs = false;
  el.pause();
  el.src = track.assetPath;
  currentIndex = index;
  applyVolume();

  if (persistIndex) {
    setMusicTrackIndex(index);
    notifyMusicTrackChange();
  }

  if (shouldPlay()) {
    startPlayback();
  }
}

export function ensureMusicPlaying(): void {
  if (!shouldPlay()) return;
  const settings = getSettings();
  if (currentIndex !== settings.musicTrackIndex) {
    playIndex(settings.musicTrackIndex, false);
    return;
  }
  if (isPlaying()) return;
  if (element?.ended) {
    onTrackEnded();
    return;
  }
  startPlayback();
}

export function playNextTrack(): void {
  const next = (getSettings().musicTrackIndex + 1) % MUSIC_TRACKS.length;
  playIndex(next, true);
}

export function playPreviousTrack(): void {
  const n = MUSIC_TRACKS.length;
  const prev = (getSettings().musicTrackIndex - 1 + n) % n;
  playIndex(prev, true);
}

export function getPlayingTrackIndex(): number {
  if (currentIndex >= 0) return currentIndex;
  return getSettings().musicTrackIndex;
}

export function getPlayingTrackTitle(): string {
  const idx = getPlayingTrackIndex();
  return MUSIC_TRACKS[idx]?.title ?? "";
}

/** For UI hints: whether background music ought to be audible right now. */
export function getMusicPlaybackSnapshot(): {
  shouldPlay: boolean;
  isPlaying: boolean;
  isPaused: boolean;
  audioLocked: boolean;
  betweenTracks: boolean;
  trackLoaded: boolean;
} {
  return {
    shouldPlay: shouldPlay(),
    isPlaying: isPlaying(),
    isPaused: isPaused(),
    audioLocked: isMusicLocked(),
    trackLoaded: currentIndex >= 0,
    betweenTracks: advancing || Boolean(element?.ended),
  };
}

export function stopMusic(): void {
  if (element) {
    pausedByUs = false;
    element.pause();
    element.removeAttribute("src");
    element.load();
  }
  currentIndex = -1;
}
