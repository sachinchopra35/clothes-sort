import type Phaser from "phaser";
import { MUSIC_TRACKS } from "./musicCatalog";
import { getSettings, setMusicTrackIndex } from "../state/settings";
import { effectiveMusicPlaybackVolume } from "./volumeBalance";
import { getAudioContext, isAudioContextStuck, replaceAudioContext } from "./audioContext";

/**
 * Background music plays through Web Audio, decoding only the current track.
 * - Decoding every track up front is ~800 MB of PCM and gets the iOS web view killed on
 *   4 GB devices (iPhone 11–13).
 * - An <audio> element would avoid decoding, but iOS then shows the game as a media
 *   player on the lock screen / Control Centre.
 */
let gain: GainNode | null = null;
let buffer: AudioBuffer | null = null;
let source: AudioBufferSourceNode | null = null;
let currentIndex = -1;
let loadToken = 0;
let loading = false;
let wantPlaying = false;
let pausedByUs = false;
let offsetSec = 0;
let startedAtSec = 0;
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

function output(): GainNode | null {
  const ctx = getAudioContext();
  if (!ctx) return null;
  if (gain && gain.context === ctx) return gain;

  if (source && gain && buffer) {
    offsetSec = Math.min(buffer.duration, Math.max(0, gain.context.currentTime - startedAtSec));
  }
  stopSource();
  gain = ctx.createGain();
  gain.gain.value = effectiveMusicVolume();
  gain.connect(ctx.destination);
  ctx.addEventListener("statechange", () => onContextStateChange(ctx));
  installLifecycleHooks();
  return gain;
}

function onContextStateChange(ctx: AudioContext): void {
  if (ctx !== getAudioContext() || ctx.state !== "running") return;
  if (wantPlaying && shouldPlay() && buffer && !source) startSource();
}

function applyVolume(): void {
  if (gain) gain.gain.value = effectiveMusicVolume();
}

function stopSource(): void {
  if (!source) return;
  source.onended = null;
  try {
    source.stop();
  } catch {
    // already stopped
  }
  source.disconnect();
  source = null;
}

function startSource(): void {
  const out = output();
  const ctx = getAudioContext();
  if (!ctx || !out || !buffer || source) return;
  if (offsetSec >= buffer.duration) offsetSec = 0;

  const node = ctx.createBufferSource();
  node.buffer = buffer;
  node.connect(out);
  node.onended = () => {
    if (source !== node) return;
    source = null;
    offsetSec = 0;
    onTrackEnded();
  };
  node.start(0, offsetSec);
  startedAtSec = ctx.currentTime - offsetSec;
  source = node;
}

function startPlayback(): void {
  pausedByUs = false;
  wantPlaying = true;
  void getAudioContext()?.resume().catch(() => undefined);
  if (buffer) startSource();
}

function pausePlayback(): void {
  wantPlaying = false;
  if (!source) return;
  const ctx = getAudioContext();
  if (ctx && buffer) {
    offsetSec = Math.min(buffer.duration, Math.max(0, ctx.currentTime - startedAtSec));
  }
  stopSource();
  pausedByUs = true;
}

function isPlaying(): boolean {
  return source !== null;
}

function isPaused(): boolean {
  return source === null && pausedByUs;
}

async function loadTrack(index: number): Promise<void> {
  const ctx = getAudioContext();
  const track = MUSIC_TRACKS[index];
  if (!ctx || !track) return;

  const token = ++loadToken;
  loading = true;
  try {
    const response = await fetch(track.assetPath);
    const data = await response.arrayBuffer();
    if (token !== loadToken) return;
    const decoded = await ctx.decodeAudioData(data);
    if (token !== loadToken) return;
    buffer = decoded;
    if (wantPlaying && shouldPlay()) startSource();
  } catch {
    // leave silent; the next track change retries
  } finally {
    if (token === loadToken) loading = false;
  }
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

function onGesture(): void {
  let ctx = getAudioContext();
  if (!ctx) return;
  if (isAudioContextStuck(ctx)) {
    ctx = replaceAudioContext();
    if (!ctx) return;
  }
  void ctx.resume().catch(() => undefined);
  if (wantPlaying && shouldPlay() && buffer) startSource();
}

let inBackground = false;

function onBackground(): void {
  if (inBackground) return;
  inBackground = true;
  resumeOnVisible = isPlaying() || (loading && wantPlaying);
  pausePlayback();
  void getAudioContext()?.suspend().catch(() => undefined);
}

function onForeground(): void {
  if (!inBackground || document.hidden) return;
  inBackground = false;
  const resume = resumeOnVisible && shouldPlay();
  resumeOnVisible = false;
  if (resume) {
    startPlayback();
  } else {
    void getAudioContext()?.resume().catch(() => undefined);
  }
}

let lifecycleHooksInstalled = false;

function installLifecycleHooks(): void {
  if (lifecycleHooksInstalled || typeof document === "undefined") return;
  lifecycleHooksInstalled = true;
  for (const type of ["touchend", "pointerup", "click", "keydown"]) {
    document.addEventListener(type, onGesture, { capture: true });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) onBackground();
    else onForeground();
  });
  window.addEventListener("pagehide", onBackground);
  window.addEventListener("pageshow", onForeground);
  window.addEventListener("focus", onForeground);
}

/** Kept for scene wiring; playback no longer depends on a Phaser scene. */
export function registerMusicScene(_scene: Phaser.Scene): void {
  output();
}

export function unlockMusicFromGesture(): void {
  onGesture();
}

/** True until the browser has allowed playback (iOS needs a user gesture first). */
export function isMusicLocked(): boolean {
  const state = getAudioContext()?.state;
  return state !== undefined && state !== "running";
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
  if (!MUSIC_TRACKS[index] || !output()) return;

  stopSource();
  buffer = null;
  offsetSec = 0;
  pausedByUs = false;
  currentIndex = index;
  wantPlaying = shouldPlay();
  applyVolume();

  if (persistIndex) {
    setMusicTrackIndex(index);
    notifyMusicTrackChange();
  }

  if (wantPlaying) {
    void getAudioContext()?.resume().catch(() => undefined);
  }
  void loadTrack(index);
}

export function ensureMusicPlaying(): void {
  if (!shouldPlay()) return;
  const settings = getSettings();
  if (currentIndex !== settings.musicTrackIndex) {
    playIndex(settings.musicTrackIndex, false);
    return;
  }
  if (isPlaying()) return;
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
    trackLoaded: buffer !== null,
    betweenTracks: advancing || loading,
  };
}

export function stopMusic(): void {
  loadToken++;
  loading = false;
  wantPlaying = false;
  pausedByUs = false;
  stopSource();
  buffer = null;
  offsetSec = 0;
  currentIndex = -1;
}
