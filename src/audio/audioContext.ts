let ctx: AudioContext | null = null;

/** One AudioContext for music and synth SFX — iOS caps how many a page may open. */
export function getAudioContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  ctx ??= new AudioContext();
  return ctx;
}
