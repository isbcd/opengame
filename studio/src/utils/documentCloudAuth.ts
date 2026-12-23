/** The startup draft handoff also reads this hint before React loads. */
export function readDocumentCloudAuthHint(): "guest" | "unknown" {
  if (typeof document === "undefined") return "unknown";
  const content = document.head
    ?.querySelector('meta[name="openmotion-auth"]')
    ?.getAttribute("content");
  if (content === "guest") return "guest";
  return "unknown";
}
