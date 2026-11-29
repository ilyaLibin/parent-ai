// What to do when downloading a reel's video fails. Videos are kept for the feed, but
// when the caption alone had the full recipe, a missing video shouldn't lose the recipe.
export type MediaOutcome = 'use' | 'skip' | 'fail';

export function planMediaOutcome(captionEnough: boolean, mediaError: unknown | null): MediaOutcome {
  if (!mediaError) return 'use';
  return captionEnough ? 'skip' : 'fail';
}
