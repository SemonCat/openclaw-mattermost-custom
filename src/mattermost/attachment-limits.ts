// Mattermost's model.PostFileidsMaxRunes is 300. Ten 26-character IDs
// serialize to 291 runes; eleven exceed the provider's post validation limit.
export const MATTERMOST_MAX_ATTACHMENTS = 10;
export const MATTERMOST_GROUPED_MEDIA_MAX_BYTES = 20 * 1024 * 1024;

export function batchMattermostAttachments(urls: readonly string[]): (readonly string[])[] {
  if (urls.length <= MATTERMOST_MAX_ATTACHMENTS) {
    return [urls];
  }
  // Use the fewest posts and distribute the files evenly, in input order.
  const count = Math.ceil(urls.length / MATTERMOST_MAX_ATTACHMENTS);
  const size = Math.floor(urls.length / count);
  const remainder = urls.length % count;
  let offset = 0;
  return Array.from({ length: count }, (_, index) => {
    const end = offset + size + (index < remainder ? 1 : 0);
    const batch = urls.slice(offset, end);
    offset = end;
    return batch;
  });
}
