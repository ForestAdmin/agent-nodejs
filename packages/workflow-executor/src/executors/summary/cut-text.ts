export default function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;

  // Half of a surrogate pair is not valid text for the AI provider.
  return text.slice(0, Math.max(0, maxLength)).replace(/[\uD800-\uDBFF]$/, '');
}
