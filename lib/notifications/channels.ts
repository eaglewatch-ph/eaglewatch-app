/** Pure: the channels a notification should actually use. When `restrict` is
 *  given, the result is the intersection (subtractive — can never ADD a channel
 *  the registry doesn't already allow). When absent, the registry channels pass
 *  through unchanged. */
export function effectiveChannels(
  metaChannels: readonly string[],
  restrict?: readonly string[],
): string[] {
  return restrict ? metaChannels.filter((c) => restrict.includes(c)) : [...metaChannels]
}
