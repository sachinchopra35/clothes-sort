let ctx: AudioContext | null = null;

/** One AudioContext for music and synth SFX — iOS caps how many a page may open. */
export function getAudioContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  ctx ??= new AudioContext();
  return ctx;
}

/**
 * iOS can leave a context "interrupted" after the app returns from the background, and
 * resume() never brings it back. Call from inside a user gesture so the new one may start.
 */
export function replaceAudioContext(): AudioContext | null {
  const old = ctx;
  ctx = null;
  void old?.close().catch(() => undefined);
  return getAudioContext();
}

export function isAudioContextStuck(context: AudioContext): boolean {
  return (context.state as string) === "interrupted" || context.state === "closed";
}
